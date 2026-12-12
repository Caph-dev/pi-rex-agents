import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PaneSplitDirection, RexAgentsConfig } from "../core/config.ts";
import { shellQuote } from "../core/host-text.ts";
import { getSharedRuntimeState, type RuntimeState } from "../core/runtime.ts";
import { inspectRexBlock, RexCliError, RexClient, type BlockInspection } from "./client.ts";

type PaneConfig = RexAgentsConfig["panes"];

export interface SurfaceContext {
  sessionId: string;
  parentBlockId?: string;
}

export type SurfaceAvailability =
  | { ok: true; context: SurfaceContext }
  | { ok: false; error: string };

export type SessionBlocksInspection =
  | { ok: true; blocks: Array<{ blockId: string; inspection: BlockInspection }> }
  | { ok: false; error: string };

export interface SurfaceLaunchOptions {
  name: string;
  cwd: string;
  scriptPath: string;
  scriptPreamble: string;
  command: string;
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

function isMissingBlock(error: unknown): boolean {
  return error instanceof RexCliError && (error.kind === "block_not_found" || error.kind === "session_not_found");
}

function isMissingSession(error: unknown): boolean {
  return error instanceof RexCliError && error.kind === "session_not_found";
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractFirstBlockId(blockIds: unknown): string | undefined {
  if (!Array.isArray(blockIds)) return undefined;
  return nonEmptyString(blockIds[0]);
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

  private assertInsideRexAllowed(): string | undefined {
    const envBlock = process.env.REX_BLOCK?.trim();
    if (!envBlock && !this.allowOutsideRex) {
      throw new RexCliError(
        "Not running inside Rex (REX_BLOCK is unset). Start Pi inside Rex or set rex.allowOutsideRex=true.",
        "unavailable",
      );
    }
    return envBlock;
  }

  async resolveContext(signal?: AbortSignal): Promise<SurfaceContext> {
    const envBlock = this.assertInsideRexAllowed();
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

  async preflight(worktreeSession = false, signal?: AbortSignal): Promise<void> {
    this.assertInsideRexAllowed();
    if (worktreeSession) {
      await this.client.listSessions({ ...CONTROL_OPTIONS, signal });
      return;
    }
    await this.resolveContext(signal);
  }

  async checkAvailability(signal?: AbortSignal): Promise<SurfaceAvailability> {
    try {
      const context = await this.resolveContext(signal);
      return { ok: true, context };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async launchSurface(options: SurfaceLaunchOptions, panes: PaneConfig): Promise<LaunchedSurface> {
    try {
      const worktreeSession = Boolean(options.worktreeSession);
      this.assertInsideRexAllowed();
      writeChildLaunchScript({ ...options, unsetOsc7577: !worktreeSession });
      if (worktreeSession) return await this.enqueuePlacement(options.signal, () => this.createWorktreeSession(options));
      const ctx = await this.resolveContext(options.signal);
      return await this.enqueuePlacement(options.signal, () => {
        if (panes.mode === "grouped") return this.createGroupedBlock(ctx.sessionId, options, panes);
        if (panes.mode === "split" && ctx.parentBlockId) {
          return this.createSplitBlock(ctx.sessionId, ctx.parentBlockId, panes.direction, options);
        }
        return this.createWindowBlock(ctx.sessionId, options.name, options);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\nRun /rex-doctor to diagnose.`, { cause: error });
    }
  }

  private async createWorktreeSession(options: SurfaceLaunchOptions): Promise<LaunchedSurface> {
    if (options.signal?.aborted) {
      throw new RexCliError("Surface creation aborted", "aborted", { cause: options.signal.reason });
    }
    const created: unknown = await this.client.apiCall(undefined, "session.create", {
      label: (options.sessionLabel || options.name || "worktree").slice(0, 128),
      initial_windows: [{ window_label: options.name.slice(0, 128), layout: blockLayout(options) }],
    }, { signal: options.signal });
    const rec = created && typeof created === "object" && !Array.isArray(created)
      ? (created as { session_id?: unknown; initial_windows?: unknown })
      : undefined;
    const sessionId = nonEmptyString(rec?.session_id);
    const firstWin = Array.isArray(rec?.initial_windows) && rec.initial_windows[0] && typeof rec.initial_windows[0] === "object"
      ? (rec.initial_windows[0] as { window_id?: unknown; block_ids?: unknown })
      : undefined;
    const windowId = nonEmptyString(firstWin?.window_id) ?? "";
    const blockId = extractFirstBlockId(firstWin?.block_ids);
    if (sessionId && blockId) {
      return { sessionId, windowId, blockId, worktreeSession: true };
    }
    // Never blindly killSession on partial create responses: preserve any returned session_id so
    // callers can retain and inspect all blocks before any destructive action.
    const detail = sessionId
      ? `Rex session.create returned incomplete IDs (session=${sessionId}, missing block_id)`
      : "Rex session.create returned incomplete IDs";
    throw new RexCliError(detail, "error", { partialSessionId: sessionId });
  }

  private async createWindowBlock(sessionId: string, label: string, options: SurfaceLaunchOptions): Promise<LaunchedSurface> {
    if (options.signal?.aborted) {
      throw new RexCliError("Surface creation aborted", "aborted", { cause: options.signal.reason });
    }
    const created: unknown = await this.client.apiCall(sessionId, "session.new_window", {
      session_id: sessionId, window_label: label.slice(0, 128), focus: false, layout: blockLayout(options),
    }, { signal: options.signal });
    const rec = created && typeof created === "object" && !Array.isArray(created)
      ? (created as { window_id?: unknown; block_ids?: unknown })
      : undefined;
    const blockId = extractFirstBlockId(rec?.block_ids);
    if (!blockId) throw new RexCliError("Rex session.new_window returned incomplete IDs", "error");
    return { sessionId, windowId: nonEmptyString(rec?.window_id) ?? "", blockId, worktreeSession: false };
  }

  private async createSplitBlock(
    sessionId: string, anchorId: string, direction: PaneSplitDirection, options: SurfaceLaunchOptions, windowId?: string,
  ): Promise<LaunchedSurface> {
    if (options.signal?.aborted) {
      throw new RexCliError("Surface creation aborted", "aborted", { cause: options.signal.reason });
    }
    const created: unknown = await this.client.apiCall(sessionId, "session.new_split", {
      session_id: sessionId, anchor_id: anchorId, direction: direction === "down" ? "vertical" : "horizontal",
      side: "after", focus: false, layout: blockLayout(options),
    }, { signal: options.signal });
    const rec = created && typeof created === "object" && !Array.isArray(created)
      ? (created as { block_ids?: unknown })
      : undefined;
    const blockId = extractFirstBlockId(rec?.block_ids);
    if (!blockId) throw new RexCliError("Rex session.new_split returned no block ID", "error");
    if (!windowId) {
      try {
        const view = await this.client.sessionView(sessionId, { ...CONTROL_OPTIONS, signal: options.signal });
        windowId = view.windows?.find((win) => win.layers?.some((layer) =>
          layer.blocks?.some((block) => block.block_id === blockId)))?.window_id ?? "";
      } catch {
        // Non-critical metadata lookup must not discard an already-created Rex block.
        windowId = "";
      }
    }
    return { sessionId, windowId, blockId, worktreeSession: false };
  }

  private async createGroupedBlock(sessionId: string, options: SurfaceLaunchOptions, panes: PaneConfig): Promise<LaunchedSurface> {
    const view = await this.client.sessionView(sessionId, { ...CONTROL_OPTIONS, signal: options.signal });
    const windows = this.state.agentsWindows;
    for (const [windowId, owned] of windows) {
      if (owned.sessionId !== sessionId) continue;
      const win = view.windows?.find((entry) => entry.window_id === windowId);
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
        if (!(error instanceof RexCliError && (error.kind === "block_not_found" || error.kind === "not_found"))) throw error;
        windows.delete(windowId);
      }
    }
    const launched = await this.createWindowBlock(sessionId, "Agents", options);
    if (launched.windowId) {
      windows.set(launched.windowId, { sessionId, blocks: [launched.blockId] });
    }
    return launched;
  }

  inspectBlock(sessionId: string | undefined, blockId: string, signal?: AbortSignal): Promise<BlockInspection> {
    return inspectRexBlock(this.client, sessionId, blockId, { signal });
  }

  async inspectSessionBlocks(sessionId: string, signal?: AbortSignal): Promise<SessionBlocksInspection> {
    let view: unknown;
    try {
      view = await this.client.sessionView(sessionId, { ...CONTROL_OPTIONS, signal });
    } catch (error) {
      if (isMissingSession(error)) return { ok: true, blocks: [] };
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!view || typeof view !== "object" || !Array.isArray((view as { windows?: unknown }).windows)) {
      return { ok: false, error: `Invalid session.view response for ${sessionId}: missing windows array.` };
    }
    const viewSessionId = (view as { session_id?: unknown }).session_id;
    if (viewSessionId !== undefined && viewSessionId !== sessionId) {
      return {
        ok: false,
        error: `Invalid session.view response: expected session ${sessionId}, got ${String(viewSessionId)}.`,
      };
    }
    const blockIds = new Set<string>();
    for (const win of (view as { windows: unknown[] }).windows) {
      if (!win || typeof win !== "object" || !Array.isArray((win as { layers?: unknown }).layers)) {
        return { ok: false, error: `Invalid session.view response for ${sessionId}: malformed window entry.` };
      }
      for (const layer of (win as { layers: unknown[] }).layers) {
        if (!layer || typeof layer !== "object" || !Array.isArray((layer as { blocks?: unknown }).blocks)) {
          return { ok: false, error: `Invalid session.view response for ${sessionId}: malformed layer entry.` };
        }
        for (const block of (layer as { blocks: unknown[] }).blocks) {
          const bid = block && typeof block === "object" ? (block as { block_id?: unknown }).block_id : undefined;
          if (typeof bid !== "string" || !bid.trim()) {
            return { ok: false, error: `Invalid session.view response for ${sessionId}: malformed block entry.` };
          }
          blockIds.add(bid);
        }
      }
    }
    const blocks = await Promise.all(
      [...blockIds].map(async (blockId) => ({
        blockId,
        inspection: await this.inspectBlock(sessionId, blockId, signal),
      })),
    );
    return { ok: true, blocks };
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
      if (!isMissingBlock(error)) throw error;
    }
  }

  async killSession(sessionId: string): Promise<void> {
    try {
      await this.client.killSession(sessionId, CONTROL_OPTIONS);
    } catch (error) {
      if (!isMissingSession(error)) throw error;
    }
  }
}
