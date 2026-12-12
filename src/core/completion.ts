import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BlockInspection } from "../rex/client.ts";
import { PI_MISSING_HINT } from "./host-text.ts";
import type { ActivitySnapshot } from "./lifecycle.ts";

export const DEFAULT_POLL_INTERVAL_MS = 1_500;

export interface ExitSidecarPayload {
  type: "done" | "error" | "ping";
  message?: string;
  errorMessage?: string;
  keepOpen?: boolean;
  summary?: string;
}

export interface CompletionResult {
  reason: "done" | "error" | "ping" | "sentinel";
  exitCode: number;
  fromSidecar?: boolean;
  errorMessage?: string;
  pingMessage?: string;
  summary?: string;
  keepOpen?: boolean;
}

export function resolvePaneKeepOpen(input: {
  failed: boolean;
  requestedKeepOpen: boolean | undefined;
  closeOnDone: boolean;
  worktree: boolean;
}): boolean {
  return input.failed || input.worktree || (input.requestedKeepOpen ?? !input.closeOnDone);
}

let pingSeq = 0;

/** Prefix for unique per-ping files so consecutive worktree pings are delivered in FIFO order without overwriting each other. */
export function getPingSidecarPrefix(exitFile: string): string {
  return `${basename(exitFile)}.ping.`;
}

function writeJsonAtomic(path: string, payload: ExitSidecarPayload | ActivitySnapshot): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function writeExitSidecarAtomic(exitFile: string, payload: ExitSidecarPayload): void {
  writeJsonAtomic(exitFile, payload);
}

export function writePingSidecarAtomic(exitFile: string, payload: ExitSidecarPayload & { type: "ping" }): void {
  const stamp = String(Date.now()).padStart(16, "0");
  const seq = String(++pingSeq).padStart(6, "0");
  const pingPath = `${exitFile}.ping.${stamp}-${seq}-${process.pid}-${randomUUID()}.json`;
  writeJsonAtomic(pingPath, payload);
}

export function interpretExitSidecar(raw: unknown): CompletionResult {
  const invalid = (detail: string): CompletionResult => ({
    reason: "error",
    exitCode: 1,
    fromSidecar: true,
    errorMessage: `Invalid subagent completion sidecar: ${detail}.`,
  });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("expected object");
  const payload = raw as Partial<ExitSidecarPayload>;
  const keepOpen = typeof payload.keepOpen === "boolean" ? { keepOpen: payload.keepOpen } : {};
  const summary = typeof payload.summary === "string" && payload.summary.trim()
    ? { summary: payload.summary.trim() } : {};
  switch (payload.type) {
    case "ping":
      return {
        reason: "ping",
        exitCode: 0,
        fromSidecar: true,
        pingMessage: typeof payload.message === "string" ? payload.message : "",
        ...keepOpen,
      };
    case "error": {
      const errorMessage = (typeof payload.errorMessage === "string" && payload.errorMessage.trim()) ||
        "Subagent exited with error (no errorMessage in sidecar).";
      return { reason: "error", exitCode: 1, fromSidecar: true, errorMessage, ...summary, ...keepOpen };
    }
    case "done":
      return { reason: "done", exitCode: 0, fromSidecar: true, ...summary, ...keepOpen };
    default:
      return invalid("unsupported type");
  }
}

/**
 * Atomically claim a sidecar file by renaming it to a consumer-private path BEFORE reading,
 * so deleting the claimed file can never delete a newer sidecar published concurrently.
 */
function consumeClaimedSidecar(path: string | undefined): CompletionResult | null {
  if (!path) return null;
  const claimed = `${path}.claimed-${process.pid}-${randomUUID()}`;
  try {
    renameSync(path, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return {
      reason: "error",
      exitCode: 1,
      fromSidecar: true,
      errorMessage: `Failed to claim subagent completion sidecar (${path}): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const text = readFileSync(claimed, "utf8");
    try {
      return interpretExitSidecar(JSON.parse(text));
    } catch (error) {
      return {
        reason: "error",
        exitCode: 1,
        fromSidecar: true,
        errorMessage: `Malformed subagent completion sidecar (${path}): ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  } catch (error) {
    return {
      reason: "error",
      exitCode: 1,
      fromSidecar: true,
      errorMessage: `Failed to read subagent completion sidecar (${path}): ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    rmSync(claimed, { force: true });
  }
}

export function consumeExitSidecar(exitFile: string | undefined): CompletionResult | null {
  return consumeClaimedSidecar(exitFile);
}

export function consumePingSidecar(exitFile: string | undefined): CompletionResult | null {
  if (!exitFile) return null;
  const dir = dirname(exitFile);
  const prefix = getPingSidecarPrefix(exitFile);
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json") && !name.includes(".tmp-") && !name.includes(".claimed-"))
      .sort();
  } catch {
    return null;
  }
  for (const name of entries) {
    const claimed = consumeClaimedSidecar(join(dir, name));
    if (claimed) return claimed;
  }
  return null;
}

/**
 * Shared exit-evidence confirmation used by monitor finalization, parent accept cancellation,
 * and post-launch compensation so session locks and cancellation verdicts never contradict each other.
 */
export async function confirmBlockEnded(options: {
  sentinelFile?: string;
  rexSessionId?: string;
  blockId: string;
  inspectBlock?: (sessionId: string | undefined, blockId: string) => Promise<BlockInspection>;
  waitMs?: number;
  closeSucceededWithoutInspector?: boolean;
}): Promise<boolean> {
  if (options.sentinelFile && existsSync(options.sentinelFile)) return true;
  if (!options.inspectBlock) return Boolean(options.closeSucceededWithoutInspector);
  const deadline = Date.now() + (options.waitMs ?? 0);
  for (;;) {
    if (options.sentinelFile && existsSync(options.sentinelFile)) return true;
    const insp = await options.inspectBlock(options.rexSessionId, options.blockId).catch(() => null);
    if (insp && (insp.kind === "missing" || (insp.kind === "present" && insp.ended))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
}

const ACTIVITY_STATES: readonly ActivitySnapshot["state"][] = [
  "starting", "active", "waiting-user", "waiting-child", "interrupted", "done", "error",
];

export function readActivitySnapshot(activityFile: string | undefined): ActivitySnapshot | null {
  if (!activityFile) return null;
  try {
    const raw = JSON.parse(readFileSync(activityFile, "utf8"));
    if (typeof raw?.ts !== "number") return null;
    const state = ACTIVITY_STATES.find((item) => item === raw.state);
    if (!state) return null;
    return {
      ts: raw.ts,
      state,
      ...(typeof raw.toolName === "string" ? { toolName: raw.toolName } : {}),
    };
  } catch {
    return null;
  }
}

export function writeActivitySnapshotAtomic(activityFile: string, snapshot: ActivitySnapshot): void {
  writeJsonAtomic(activityFile, snapshot);
}

export interface WaitForCompletionOptions {
  exitFile?: string;
  sentinelFile?: string;
  activityFile?: string;
  intervalMs: number;
  disappearanceGraceMs?: number;
  inspectBlock?: () => Promise<BlockInspection>;
  onBlockInspection?: (inspection: BlockInspection, observedAt: number) => void;
  onActivitySnapshot?: (snapshot: ActivitySnapshot) => void;
  onWakeRegistrar?: (wake: (() => void) | undefined) => void;
}

function processError(exitCode: number, message: string): CompletionResult {
  return {
    reason: "error",
    exitCode,
    fromSidecar: false,
    errorMessage: exitCode === 127 ? `${message}\n${PI_MISSING_HINT}` : message,
  };
}

function checkCompletionArtifacts({ exitFile, sentinelFile }: WaitForCompletionOptions): CompletionResult | null {
  // Always check terminal exit sidecar BEFORE non-terminal ping or sentinel.
  const terminalSidecar = consumeExitSidecar(exitFile);
  if (terminalSidecar) return terminalSidecar;
  const pingSidecar = consumePingSidecar(exitFile);
  if (pingSidecar) return pingSidecar;
  if (!sentinelFile) return null;
  try {
    const text = readFileSync(sentinelFile, "utf8").trim();
    if (!/^\d+$/.test(text)) return null;
    const raced = consumeExitSidecar(exitFile);
    if (raced) return raced;
    const code = Number(text);
    return code === 0 ? { reason: "sentinel", exitCode: 0, fromSidecar: false }
      : processError(code, `Subagent process exited with code ${code}.`);
  } catch {
    return null;
  }
}

async function waitDisappearanceGrace(signal: AbortSignal, options: WaitForCompletionOptions) {
  const deadline = Date.now() + (options.disappearanceGraceMs ?? 250);
  for (;;) {
    signal.throwIfAborted();
    const found = checkCompletionArtifacts(options);
    const remaining = deadline - Date.now();
    if (found || remaining <= 0) return found;
    await sleep(Math.min(40, remaining), undefined, { signal });
  }
}

async function sleepWakeable(
  ms: number,
  signal: AbortSignal,
  registerWake?: (wake: (() => void) | undefined) => void,
): Promise<void> {
  const wakeController = new AbortController();
  const onParentAbort = () => wakeController.abort(signal.reason);
  signal.addEventListener("abort", onParentAbort, { once: true });
  registerWake?.(() => wakeController.abort("wake"));
  try {
    await sleep(ms, undefined, { signal: wakeController.signal, ref: false });
  } catch (error) {
    if (signal.aborted) throw error;
  } finally {
    registerWake?.(undefined);
    signal.removeEventListener("abort", onParentAbort);
  }
}

export async function waitForCompletion(signal: AbortSignal, options: WaitForCompletionOptions): Promise<CompletionResult> {
  for (;;) {
    signal.throwIfAborted();
    const artifact = checkCompletionArtifacts(options);
    if (artifact) return artifact;

    const activity = readActivitySnapshot(options.activityFile);
    if (activity) options.onActivitySnapshot?.(activity);

    if (options.inspectBlock) {
      let inspection: BlockInspection;
      try {
        inspection = await options.inspectBlock();
      } catch (error) {
        inspection = { kind: "unavailable", error: error instanceof Error ? error.message : String(error) };
      }
      signal.throwIfAborted();
      options.onBlockInspection?.(inspection, inspection.kind === "present" ? inspection.observedAt : Date.now());
      if (inspection.kind === "missing" || (inspection.kind === "present" && inspection.ended)) {
        const raced = await waitDisappearanceGrace(signal, options);
        if (raced) return raced;
        if (inspection.kind === "missing") return processError(1, "Subagent block disappeared before completion evidence was recorded.");
        const code = inspection.exitCode;
        return code
          ? processError(code, `Subagent process exited with code ${code} before completion evidence was recorded.`)
          : processError(1, "Subagent process ended before completion evidence was recorded.");
      }
    }

    await sleepWakeable(options.intervalMs, signal, options.onWakeRegistrar);
  }
}
