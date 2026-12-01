import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PaneConfig } from "../core/config.ts";
import { NEXT_STEP_DOCTOR, appendNextStep, shellQuote } from "../core/host-text.ts";
import { RexCliError, RexClient, type RexSessionView } from "./cli.ts";
import { inspectRexBlock, type BlockInspection } from "./inspect.ts";

export interface SurfaceContext {
  sessionId: string;
  parentBlockId?: string;
}

export interface SurfaceLaunchOptions {
  name: string;
  cwd: string;
  scriptPath: string;
  scriptPreamble: string;
  command: string;
  placement?: "grouped" | "tab" | "split";
  splitDirection?: "right" | "down";
  sessionLabel?: string;
  worktreeSession?: boolean;
  signal?: AbortSignal;
}

export interface LaunchedSurface {
  sessionId: string;
  windowId: string;
  blockId: string;
  worktreeSession: boolean;
}

interface OwnedAgentsWindow {
  sessionId: string;
  windowId: string;
  blocks: string[];
}

const AGENTS_WINDOWS_KEY = Symbol.for("pi-rex-agents:agents-windows");
const PLACEMENT_QUEUE_KEY = Symbol.for("pi-rex-agents:placement-queue");
const TERMINAL_FLAVOR = "com.superlogical.terminal.shell";

function getOwnedAgentsWindows(): Map<string, OwnedAgentsWindow> {
  const g = globalThis as Record<symbol, Map<string, OwnedAgentsWindow> | undefined>;
  let map = g[AGENTS_WINDOWS_KEY];
  if (!map) {
    map = new Map<string, OwnedAgentsWindow>();
    g[AGENTS_WINDOWS_KEY] = map;
  }
  return map;
}

function getPlacementQueueState(): { tail: Promise<void> } {
  const g = globalThis as Record<symbol, { tail: Promise<void> } | undefined>;
  let state = g[PLACEMENT_QUEUE_KEY];
  if (!state) {
    state = { tail: Promise.resolve() };
    g[PLACEMENT_QUEUE_KEY] = state;
  }
  return state;
}

function enqueuePlacement<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const queue = getPlacementQueueState();
  const run = async (): Promise<T> => {
    if (signal?.aborted) {
      throw new RexCliError("Surface creation aborted", "aborted", { cause: signal.reason });
    }
    return fn();
  };
  const next = queue.tail.then(run, run);
  queue.tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function writeChildLaunchScript(input: {
  scriptPath: string;
  scriptPreamble: string;
  command: string;
  unsetOsc7577: boolean;
}): void {
  mkdirSync(dirname(input.scriptPath), { recursive: true });
  const lines = [
    "#!/bin/bash",
    'for rex_key in ${!PI_REX_AGENT_@} ${!PI_SUBAGENT_@} ${!HERDR_@}; do unset "$rex_key"; done',
    "unset PI_DENY_TOOLS",
  ];
  if (input.unsetOsc7577) {
    lines.push("unset OSC7577_TOKEN");
  }
  lines.push(input.scriptPreamble, `export PATH=${shellQuote(process.env.PATH ?? "")}`, input.command, "");
  writeFileSync(input.scriptPath, lines.join("\n"), { mode: 0o600 });
}

function collectWindowLiveBlocks(view: RexSessionView, windowId: string): string[] {
  const win = view.windows.find((entry) => entry.window_id === windowId);
  if (!win?.layers) return [];
  const ids: string[] = [];
  for (const layer of win.layers) {
    for (const block of layer.blocks ?? []) {
      if (block.block_id) ids.push(block.block_id);
    }
  }
  return ids;
}

export class RexSurfaceProvider {
  readonly client: RexClient;
  allowOutsideRex: boolean;
  resumeWorktrees: boolean;

  constructor(options?: {
    client?: RexClient;
    allowOutsideRex?: boolean;
    resumeWorktrees?: boolean;
  }) {
    this.client = options?.client ?? new RexClient();
    this.allowOutsideRex = options?.allowOutsideRex ?? false;
    this.resumeWorktrees = options?.resumeWorktrees ?? true;
  }

  async resolveContext(signal?: AbortSignal): Promise<SurfaceContext> {
    const envBlock = process.env.REX_BLOCK?.trim();
    if (!envBlock && !this.allowOutsideRex) {
      throw new RexCliError(
        "Not running inside Rex (REX_BLOCK is unset). Start Pi inside Rex or set rex.allowOutsideRex=true.",
        "unavailable",
      );
    }

    const whoami = await this.client.whoami({ timeoutMs: 5_000, signal });
    if (whoami.session_id) {
      return {
        sessionId: whoami.session_id,
        ...(envBlock ? { parentBlockId: envBlock } : whoami.block_id ? { parentBlockId: whoami.block_id } : {}),
      };
    }

    if (!this.allowOutsideRex) {
      throw new RexCliError(
        "Unable to resolve active Rex session from rex whoami.",
        "unavailable",
      );
    }

    const sessions = await this.client.listSessions({ timeoutMs: 5_000, signal });
    const first = sessions[0];
    if (!first?.session_id) {
      throw new RexCliError("No Rex sessions available on the server.", "unavailable");
    }
    return { sessionId: first.session_id };
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.resolveContext();
      return true;
    } catch {
      return false;
    }
  }

  setupHint(): string {
    return "Start Pi inside a Rex terminal (or set rex.allowOutsideRex=true in ~/.pi/agent/rex-agents/config.json with a running Rex server).";
  }

  async launchSurface(
    options: SurfaceLaunchOptions,
    paneConfig: PaneConfig,
  ): Promise<LaunchedSurface> {
    try {
      return await this.openSurface(options, paneConfig);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(appendNextStep(message, NEXT_STEP_DOCTOR), { cause: error });
    }
  }

  private async openSurface(
    options: SurfaceLaunchOptions,
    paneConfig: PaneConfig,
  ): Promise<LaunchedSurface> {
    const worktreeSession = Boolean(options.worktreeSession);
    writeChildLaunchScript({
      scriptPath: options.scriptPath,
      scriptPreamble: options.scriptPreamble,
      command: options.command,
      unsetOsc7577: !(worktreeSession && this.resumeWorktrees),
    });

    if (worktreeSession) {
      return enqueuePlacement(options.signal, () => this.createWorktreeSession(options));
    }

    const ctx = await this.resolveContext(options.signal);
    const mode = options.placement ?? paneConfig.mode;

    return enqueuePlacement(options.signal, async () => {
      if (mode === "grouped") {
        return this.createGroupedBlock(ctx, options, paneConfig);
      }
      if (mode === "split" && ctx.parentBlockId) {
        return this.createSplitBlock(
          ctx.sessionId,
          ctx.parentBlockId,
          options.splitDirection ?? paneConfig.direction,
          options,
        );
      }
      return this.createWindowBlock(ctx.sessionId, options.name, options);
    });
  }

  private blockNode(options: SurfaceLaunchOptions): Record<string, unknown> {
    return {
      block: {
        flavor: TERMINAL_FLAVOR,
        label: options.name.slice(0, 128),
        options: {
          cwd: options.cwd,
          command: ["/bin/bash", options.scriptPath],
          exit: {
            on_completion: false,
          },
        },
      },
    };
  }

  private async createWorktreeSession(options: SurfaceLaunchOptions): Promise<LaunchedSurface> {
    const label = (options.sessionLabel || options.name || "worktree").slice(0, 128);
    const created = await this.client.apiCall<{
      session_id: string;
      initial_windows?: Array<{ window_id: string; block_ids: string[] }>;
    }>(
      undefined,
      "session.create",
      {
        label,
        initial_windows: [
          {
            window_label: options.name.slice(0, 128),
            layout: {
              block: {
                flavor: TERMINAL_FLAVOR,
                label: options.name.slice(0, 128),
                options: {
                  cwd: options.cwd,
                  initial_input: `bash ${shellQuote(options.scriptPath)}\n`,
                },
              },
            },
          },
        ],
      },
      { timeoutMs: 10_000, signal: options.signal },
    );

    const win = created.initial_windows?.[0];
    const blockId = win?.block_ids?.[0];
    if (!created.session_id || !win?.window_id || !blockId) {
      throw new RexCliError("Rex session.create returned incomplete IDs", "error");
    }

    return {
      sessionId: created.session_id,
      windowId: win.window_id,
      blockId,
      worktreeSession: true,
    };
  }

  private async createWindowBlock(
    sessionId: string,
    windowLabel: string,
    options: SurfaceLaunchOptions,
  ): Promise<LaunchedSurface> {
    const created = await this.client.apiCall<{
      window_id: string;
      block_ids: string[];
    }>(
      sessionId,
      "session.new_window",
      {
        session_id: sessionId,
        window_label: windowLabel.slice(0, 128),
        focus: false,
        layout: this.blockNode(options),
      },
      { timeoutMs: 10_000, signal: options.signal },
    );

    const blockId = created.block_ids?.[0];
    if (!created.window_id || !blockId) {
      throw new RexCliError("Rex session.new_window returned incomplete IDs", "error");
    }
    return {
      sessionId,
      windowId: created.window_id,
      blockId,
      worktreeSession: false,
    };
  }

  private async createSplitBlock(
    sessionId: string,
    anchorBlockId: string,
    direction: "right" | "down",
    options: SurfaceLaunchOptions,
    windowIdHint?: string,
  ): Promise<LaunchedSurface> {
    const created = await this.client.apiCall<{
      anchor_id: string;
      block_ids: string[];
    }>(
      sessionId,
      "session.new_split",
      {
        session_id: sessionId,
        anchor_id: anchorBlockId,
        direction: direction === "down" ? "vertical" : "horizontal",
        side: "after",
        focus: false,
        layout: this.blockNode(options),
      },
      { timeoutMs: 10_000, signal: options.signal },
    );

    const blockId = created.block_ids?.[0];
    if (!blockId) {
      throw new RexCliError("Rex session.new_split returned no block ID", "error");
    }

    let windowId = windowIdHint ?? "";
    if (!windowId) {
      const view = await this.client.sessionView(sessionId, { timeoutMs: 5_000, signal: options.signal });
      const found = view.windows.find((w) =>
        w.layers?.some((layer) => layer.blocks?.some((b) => b.block_id === blockId)),
      );
      windowId = found?.window_id ?? "";
    }

    return {
      sessionId,
      windowId,
      blockId,
      worktreeSession: false,
    };
  }

  private async createGroupedBlock(
    ctx: SurfaceContext,
    options: SurfaceLaunchOptions,
    paneConfig: PaneConfig,
  ): Promise<LaunchedSurface> {
    const maxPerTab = Math.max(1, paneConfig.maxPerTab);
    const ownedWindows = getOwnedAgentsWindows();
    const view = await this.client.sessionView(ctx.sessionId, { timeoutMs: 5_000, signal: options.signal });

    let targetWindow: OwnedAgentsWindow | undefined;
    for (const [windowId, owned] of ownedWindows.entries()) {
      if (owned.sessionId !== ctx.sessionId) continue;
      const liveBlocks = collectWindowLiveBlocks(view, windowId);
      if (liveBlocks.length === 0) {
        ownedWindows.delete(windowId);
        continue;
      }
      owned.blocks = owned.blocks.filter((id) => liveBlocks.includes(id));
      if (liveBlocks.length < maxPerTab && !targetWindow) {
        targetWindow = owned;
      }
    }

    if (targetWindow && targetWindow.blocks.length > 0) {
      const anchor = targetWindow.blocks[targetWindow.blocks.length - 1];
      try {
        const splitResult = await this.createSplitBlock(
          ctx.sessionId,
          anchor,
          paneConfig.direction,
          options,
          targetWindow.windowId,
        );
        targetWindow.blocks.push(splitResult.blockId);
        return splitResult;
      } catch (error) {
        if (!(error instanceof RexCliError && error.kind === "not_found")) {
          throw error;
        }
        ownedWindows.delete(targetWindow.windowId);
      }
    }

    const launched = await this.createWindowBlock(ctx.sessionId, "Agents", options);
    ownedWindows.set(launched.windowId, {
      sessionId: ctx.sessionId,
      windowId: launched.windowId,
      blocks: [launched.blockId],
    });
    return launched;
  }

  inspectBlock(sessionId: string | undefined, blockId: string): Promise<BlockInspection> {
    return inspectRexBlock(this.client, sessionId, blockId);
  }

  readScreen(sessionId: string | undefined, blockId: string, lines = 40): Promise<string> {
    return this.client.captureBlock(sessionId, blockId, { lines, timeoutMs: 5_000 });
  }

  sendText(sessionId: string | undefined, blockId: string, text: string): Promise<void> {
    return this.client.sendText(sessionId, blockId, text, { timeoutMs: 5_000 });
  }

  sendEscape(sessionId: string | undefined, blockId: string): Promise<void> {
    return this.client.sendKey(sessionId, blockId, "escape", { timeoutMs: 5_000 });
  }

  focusBlock(sessionId: string, blockId: string): Promise<void> {
    return this.client.focusBlock(sessionId, blockId, { timeoutMs: 5_000 });
  }

  async closeBlock(sessionId: string | undefined, blockId: string): Promise<void> {
    try {
      await this.client.closeBlock(sessionId, blockId, { timeoutMs: 5_000 });
    } catch (error) {
      if (error instanceof RexCliError && (error.kind === "not_found" || error.kind === "session_not_found")) {
        return;
      }
      throw error;
    }
  }

  async killSession(sessionId: string): Promise<void> {
    try {
      await this.client.killSession(sessionId, { timeoutMs: 5_000 });
    } catch (error) {
      if (error instanceof RexCliError && (error.kind === "not_found" || error.kind === "session_not_found")) {
        return;
      }
      throw error;
    }
  }
}
