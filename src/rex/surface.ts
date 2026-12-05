import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PanePlacementMode, PaneSplitDirection, RexAgentsConfig } from "../core/config.ts";
import { NEXT_STEP_DOCTOR, appendNextStep, shellQuote } from "../core/host-text.ts";
import { getSharedRuntimeState, type RuntimeState } from "../core/runtime.ts";
import { inspectRexBlock, RexCliError, RexClient, type BlockInspection } from "./client.ts";

type PaneConfig = RexAgentsConfig["panes"];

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
  placement?: PanePlacementMode;
  splitDirection?: PaneSplitDirection;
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

type PlacementState = Pick<RuntimeState, "agentsWindows" | "placementTail">;
const CONTROL_OPTIONS = { timeoutMs: 5_000 };

export function writeChildLaunchScript(input: {
  scriptPath: string;
  scriptPreamble: string;
  command: string;
  unsetOsc7577: boolean;
}): void {
  mkdirSync(dirname(input.scriptPath), { recursive: true });
  const lines = [
    "#!/bin/bash",
    'for rex_key in ${!PI_REX_AGENT_@}; do unset "$rex_key"; done',
    "unset PI_DENY_TOOLS",
    ...(input.unsetOsc7577 ? ["unset OSC7577_TOKEN"] : []),
    input.scriptPreamble,
    `export PATH=${shellQuote(process.env.PATH ?? "")}`,
    input.command,
    "",
  ];
  writeFileSync(input.scriptPath, lines.join("\n"), { mode: 0o600 });
}

function blockLayout({ name, cwd, scriptPath }: SurfaceLaunchOptions) {
  return {
    block: {
      flavor: "com.superlogical.terminal.shell",
      label: name.slice(0, 128),
      options: { cwd, command: ["/bin/bash", scriptPath], exit: { on_completion: false } },
    },
  };
}

function isMissing(error: unknown): boolean {
  return error instanceof RexCliError && (error.kind === "not_found" || error.kind === "session_not_found");
}

export class RexSurfaceProvider {
  readonly client: RexClient;
  allowOutsideRex: boolean;

  private readonly state: PlacementState;

  constructor({ client = new RexClient(), allowOutsideRex = false, state = getSharedRuntimeState() }: {
    client?: RexClient; allowOutsideRex?: boolean; state?: PlacementState;
  } = {}) {
    this.client = client;
    this.allowOutsideRex = allowOutsideRex;
    this.state = state;
  }

  private enqueuePlacement(signal: AbortSignal | undefined, create: () => Promise<LaunchedSurface>): Promise<LaunchedSurface> {
    const next = this.state.placementTail.then(() => {
      if (signal?.aborted) throw new RexCliError("Surface creation aborted", "aborted", { cause: signal.reason });
      return create();
    });
    this.state.placementTail = next.then(() => {}, () => {});
    return next;
  }

  async resolveContext(signal?: AbortSignal): Promise<SurfaceContext> {
    const envBlock = process.env.REX_BLOCK?.trim();
    if (!envBlock && !this.allowOutsideRex) {
      throw new RexCliError("Not running inside Rex (REX_BLOCK is unset). Start Pi inside Rex or set rex.allowOutsideRex=true.", "unavailable");
    }
    const options = { ...CONTROL_OPTIONS, signal };
    const whoami = await this.client.whoami(options);
    if (whoami.session_id) return { sessionId: whoami.session_id, parentBlockId: envBlock || whoami.block_id };
    if (!this.allowOutsideRex) {
      throw new RexCliError("Unable to resolve active Rex session from rex whoami.", "unavailable");
    }
    const [first] = await this.client.listSessions(options);
    if (!first?.session_id) throw new RexCliError("No Rex sessions available on the server.", "unavailable");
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

  async launchSurface(options: SurfaceLaunchOptions, panes: PaneConfig): Promise<LaunchedSurface> {
    try {
      const worktreeSession = Boolean(options.worktreeSession);
      writeChildLaunchScript({ ...options, unsetOsc7577: !worktreeSession });
      if (worktreeSession) return await this.enqueuePlacement(options.signal, () => this.createWorktreeSession(options));
      const ctx = await this.resolveContext(options.signal);
      const mode = options.placement ?? panes.mode;
      return await this.enqueuePlacement(options.signal, () => {
        if (mode === "grouped") return this.createGroupedBlock(ctx.sessionId, options, panes);
        if (mode === "split" && ctx.parentBlockId) {
          return this.createSplitBlock(ctx.sessionId, ctx.parentBlockId, options.splitDirection ?? panes.direction, options);
        }
        return this.createWindowBlock(ctx.sessionId, options.name, options);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(appendNextStep(message, NEXT_STEP_DOCTOR), { cause: error });
    }
  }

  private async createWorktreeSession(options: SurfaceLaunchOptions): Promise<LaunchedSurface> {
    const created = await this.client.apiCall<{
      session_id: string;
      initial_windows?: Array<{ window_id: string; block_ids: string[] }>;
    }>(undefined, "session.create", {
      label: (options.sessionLabel || options.name || "worktree").slice(0, 128),
      initial_windows: [{ window_label: options.name.slice(0, 128), layout: blockLayout(options) }],
    }, { signal: options.signal });
    const win = created.initial_windows?.[0];
    const blockId = win?.block_ids?.[0];
    if (!created.session_id || !win?.window_id || !blockId) {
      throw new RexCliError("Rex session.create returned incomplete IDs", "error");
    }
    return { sessionId: created.session_id, windowId: win.window_id, blockId, worktreeSession: true };
  }

  private async createWindowBlock(sessionId: string, label: string, options: SurfaceLaunchOptions): Promise<LaunchedSurface> {
    const created = await this.client.apiCall<{ window_id: string; block_ids: string[] }>(sessionId, "session.new_window", {
      session_id: sessionId, window_label: label.slice(0, 128), focus: false, layout: blockLayout(options),
    }, { signal: options.signal });
    const blockId = created.block_ids?.[0];
    if (!created.window_id || !blockId) throw new RexCliError("Rex session.new_window returned incomplete IDs", "error");
    return { sessionId, windowId: created.window_id, blockId, worktreeSession: false };
  }

  private async createSplitBlock(
    sessionId: string, anchorId: string, direction: PaneSplitDirection, options: SurfaceLaunchOptions, windowId?: string,
  ): Promise<LaunchedSurface> {
    const created = await this.client.apiCall<{ block_ids: string[] }>(sessionId, "session.new_split", {
      session_id: sessionId, anchor_id: anchorId, direction: direction === "down" ? "vertical" : "horizontal",
      side: "after", focus: false, layout: blockLayout(options),
    }, { signal: options.signal });
    const blockId = created.block_ids?.[0];
    if (!blockId) throw new RexCliError("Rex session.new_split returned no block ID", "error");
    if (!windowId) {
      const view = await this.client.sessionView(sessionId, { ...CONTROL_OPTIONS, signal: options.signal });
      windowId = view.windows.find((win) => win.layers?.some((layer) =>
        layer.blocks?.some((block) => block.block_id === blockId)))?.window_id ?? "";
    }
    return { sessionId, windowId, blockId, worktreeSession: false };
  }

  private async createGroupedBlock(sessionId: string, options: SurfaceLaunchOptions, panes: PaneConfig): Promise<LaunchedSurface> {
    const view = await this.client.sessionView(sessionId, { ...CONTROL_OPTIONS, signal: options.signal });
    const windows = this.state.agentsWindows;
    for (const [windowId, owned] of windows) {
      if (owned.sessionId !== sessionId) continue;
      const win = view.windows.find((entry) => entry.window_id === windowId);
      const live = new Set(win?.layers?.flatMap((layer) => layer.blocks?.map((block) => block.block_id) ?? []));
      owned.blocks = owned.blocks.filter((id) => live.has(id));
      const anchor = owned.blocks.at(-1);
      if (!anchor) windows.delete(windowId);
      if (!anchor || live.size >= panes.maxPerTab) continue;
      try {
        const launched = await this.createSplitBlock(sessionId, anchor, panes.direction, options, windowId);
        owned.blocks.push(launched.blockId);
        return launched;
      } catch (error) {
        if (!(error instanceof RexCliError && error.kind === "not_found")) throw error;
        windows.delete(windowId);
      }
    }
    const launched = await this.createWindowBlock(sessionId, "Agents", options);
    windows.set(launched.windowId, { sessionId, blocks: [launched.blockId] });
    return launched;
  }

  inspectBlock(sessionId: string | undefined, blockId: string, signal?: AbortSignal): Promise<BlockInspection> {
    return inspectRexBlock(this.client, sessionId, blockId, { signal });
  }

  readScreen(sessionId: string | undefined, blockId: string, lines = 40): Promise<string> {
    return this.client.captureBlock(sessionId, blockId, { ...CONTROL_OPTIONS, lines });
  }

  sendText(sessionId: string | undefined, blockId: string, text: string): Promise<void> {
    return this.client.sendText(sessionId, blockId, text, CONTROL_OPTIONS);
  }

  sendEscape(sessionId: string | undefined, blockId: string): Promise<void> {
    return this.client.sendKey(sessionId, blockId, "escape", CONTROL_OPTIONS);
  }

  focusBlock(sessionId: string, blockId: string): Promise<void> {
    return this.client.focusBlock(sessionId, blockId, CONTROL_OPTIONS);
  }

  async closeBlock(sessionId: string | undefined, blockId: string): Promise<void> {
    try {
      await this.client.closeBlock(sessionId, blockId, CONTROL_OPTIONS);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async killSession(sessionId: string): Promise<void> {
    try {
      await this.client.killSession(sessionId, CONTROL_OPTIONS);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}
