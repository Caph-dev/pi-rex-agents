import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BlockInspection, RexEventWatcher } from "../rex/inspect.ts";
import { NEXT_STEP_PI_BIN, appendNextStep } from "./host-text.ts";
import type { ActivitySnapshot } from "./lifecycle.ts";

export const TERMINAL_SENTINEL_RE = /__REX_AGENT_DONE_(\d+)__/;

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
  if (input.failed) return true;
  if (input.requestedKeepOpen !== undefined) return input.requestedKeepOpen;
  if (input.worktree) return true;
  return !input.closeOnDone;
}

export function getExitSidecarPath(sessionFile: string): string {
  return `${sessionFile}.exit`;
}

export function writeExitSidecarAtomic(sessionFile: string, payload: ExitSidecarPayload): void {
  const path = getExitSidecarPath(sessionFile);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tmp, path);
}

export function interpretExitSidecar(raw: unknown): CompletionResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      reason: "error",
      exitCode: 1,
      errorMessage: "Invalid subagent completion sidecar: expected object.",
    };
  }
  const payload = raw as Partial<ExitSidecarPayload>;
  const keepOpen = typeof payload.keepOpen === "boolean" ? { keepOpen: payload.keepOpen } : {};
  const summary = typeof payload.summary === "string" && payload.summary.trim()
    ? { summary: payload.summary.trim() }
    : {};

  if (payload.type === "ping") {
    return {
      reason: "ping",
      exitCode: 0,
      pingMessage: typeof payload.message === "string" ? payload.message : "",
      ...keepOpen,
    };
  }
  if (payload.type === "error") {
    const errorMessage =
      typeof payload.errorMessage === "string" && payload.errorMessage.trim()
        ? payload.errorMessage.trim()
        : "Subagent exited with error (no errorMessage in sidecar).";
    return {
      reason: "error",
      exitCode: 1,
      errorMessage,
      ...keepOpen,
    };
  }
  if (payload.type === "done") {
    return {
      reason: "done",
      exitCode: 0,
      ...summary,
      ...keepOpen,
    };
  }
  return {
    reason: "error",
    exitCode: 1,
    errorMessage: "Invalid subagent completion sidecar: unsupported type.",
  };
}

export function consumeExitSidecar(sessionFile: string | undefined): CompletionResult | null {
  if (!sessionFile) return null;
  const path = getExitSidecarPath(sessionFile);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const result = interpretExitSidecar(parsed);
    rmSync(path, { force: true });
    return result;
  } catch {
    return null;
  }
}

export function readActivitySnapshot(activityFile: string | undefined): ActivitySnapshot | null {
  if (!activityFile || !existsSync(activityFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(activityFile, "utf8")) as {
      ts?: unknown;
      runningChildId?: unknown;
      state?: unknown;
      toolName?: unknown;
      turnCount?: unknown;
    };
    if (typeof parsed.ts !== "number" || typeof parsed.state !== "string") return null;
    const state = normalizeActivityState(parsed.state, parsed.toolName);
    if (!state) return null;
    return {
      ts: parsed.ts,
      state,
      ...(typeof parsed.runningChildId === "string" ? { runningChildId: parsed.runningChildId } : {}),
      ...(typeof parsed.toolName === "string" ? { toolName: parsed.toolName } : {}),
      ...(typeof parsed.turnCount === "number" ? { turnCount: parsed.turnCount } : {}),
    };
  } catch {
    return null;
  }
}

function normalizeActivityState(state: string, toolName: unknown): ActivitySnapshot["state"] | null {
  if (state === "waiting") return toolName === "grandchildren" ? "waiting-child" : "waiting-user";
  if (
    state === "starting" ||
    state === "active" ||
    state === "waiting-user" ||
    state === "waiting-child" ||
    state === "interrupted" ||
    state === "done" ||
    state === "error"
  ) {
    return state;
  }
  return null;
}

export function writeActivitySnapshotAtomic(activityFile: string, snapshot: ActivitySnapshot): void {
  mkdirSync(dirname(activityFile), { recursive: true, mode: 0o700 });
  const tmp = `${activityFile}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 });
  renameSync(tmp, activityFile);
}

function missingPiStep(message: string, code: number): string {
  if (code !== 127) return message;
  return appendNextStep(message, NEXT_STEP_PI_BIN);
}

export function extractTerminalExitCode(screen: string): number | null {
  const match = screen.match(TERMINAL_SENTINEL_RE);
  return match ? Number.parseInt(match[1], 10) : null;
}

export interface WaitForCompletionOptions {
  sessionFile?: string;
  sentinelFile?: string;
  activityFile?: string;
  blockId?: string;
  intervalMs: number;
  disappearanceGraceMs?: number;
  inspectBlock?: () => Promise<BlockInspection>;
  readTerminalTail?: () => Promise<string>;
  eventWatcher?: RexEventWatcher;
  onBlockInspection?: (inspection: BlockInspection, observedAt: number) => void;
  onActivitySnapshot?: (snapshot: ActivitySnapshot) => void;
  onTick?: (elapsedSec: number) => void;
}

function checkCompletionArtifacts(options: WaitForCompletionOptions): CompletionResult | null {
  const sidecar = consumeExitSidecar(options.sessionFile);
  if (sidecar) return sidecar;
  if (options.sentinelFile && existsSync(options.sentinelFile)) {
    let code = 0;
    try {
      const raw = readFileSync(options.sentinelFile, "utf8").trim();
      const parsed = Number.parseInt(raw, 10);
      if (Number.isInteger(parsed)) code = parsed;
    } catch {
      // treat empty sentinel as 0
    }
    if (code !== 0) {
      return {
        reason: "error",
        exitCode: code,
        errorMessage: missingPiStep(`Subagent process exited with code ${code}.`, code),
      };
    }
    return { reason: "sentinel", exitCode: 0 };
  }
  return null;
}

class WakeGate {
  private resolver: (() => void) | undefined;

  wake(): void {
    const r = this.resolver;
    this.resolver = undefined;
    r?.();
  }

  wait(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error("aborted"));
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (this.resolver === wakeFn) this.resolver = undefined;
        if (err) reject(err);
        else resolve();
      };
      const wakeFn = () => finish();
      const onAbort = () => finish(new Error("aborted"));
      const timer = setTimeout(() => finish(), ms);
      timer.unref?.();
      this.resolver = wakeFn;
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

async function waitDisappearanceGrace(
  signal: AbortSignal,
  options: WaitForCompletionOptions,
): Promise<CompletionResult | null> {
  const immediate = checkCompletionArtifacts(options);
  if (immediate) return immediate;

  const graceMs = Math.max(0, options.disappearanceGraceMs ?? 500);
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && !signal.aborted) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.min(40, Math.max(1, deadline - Date.now())));
      t.unref?.();
    });
    const found = checkCompletionArtifacts(options);
    if (found) return found;
    if (options.readTerminalTail) {
      try {
        const code = extractTerminalExitCode(await options.readTerminalTail());
        if (code !== null) {
          return code === 0
            ? { reason: "sentinel", exitCode: 0 }
            : { reason: "error", exitCode: code, errorMessage: missingPiStep(`Subagent exited with code ${code}.`, code) };
        }
      } catch {
        // ignore read error after disappearance
      }
    }
  }
  return null;
}

export async function waitForCompletion(
  signal: AbortSignal,
  options: WaitForCompletionOptions,
): Promise<CompletionResult> {
  const startedAt = Date.now();
  const wakeGate = new WakeGate();
  const unsubscribe =
    options.eventWatcher && options.blockId
      ? options.eventWatcher.subscribe(options.blockId, () => wakeGate.wake())
      : undefined;

  try {
    for (;;) {
      if (signal.aborted) throw new Error("aborted");

      const artifact = checkCompletionArtifacts(options);
      if (artifact) return artifact;

      const activity = readActivitySnapshot(options.activityFile);
      if (activity) {
        options.onActivitySnapshot?.(activity);
      }

      if (options.readTerminalTail) {
        try {
          const tail = await options.readTerminalTail();
          const code = extractTerminalExitCode(tail);
          if (code !== null) {
            // Give sidecar a brief grace window if child wrote sidecar right before exiting
            const sidecar = await waitDisappearanceGrace(signal, {
              ...options,
              disappearanceGraceMs: 250,
            });
            if (sidecar && sidecar.reason !== "sentinel") return sidecar;
            return code === 0
              ? { reason: "sentinel", exitCode: 0 }
              : { reason: "error", exitCode: code, errorMessage: missingPiStep(`Subagent exited with code ${code}.`, code) };
          }
        } catch {
          // terminal read may fail once block closes
        }
      }

      if (options.inspectBlock) {
        let inspection: BlockInspection;
        try {
          inspection = await options.inspectBlock();
        } catch {
          inspection = { kind: "unavailable", error: "inspectBlock threw" };
        }
        const observedAt = Date.now();
        options.onBlockInspection?.(inspection, observedAt);

        if (inspection.kind === "missing" || (inspection.kind === "present" && inspection.ended)) {
          const raced = await waitDisappearanceGrace(signal, options);
          if (raced) return raced;
          if (inspection.kind === "present" && inspection.exitCode !== undefined && inspection.exitCode !== 0) {
            return {
              reason: "error",
              exitCode: inspection.exitCode,
              errorMessage: missingPiStep(
                `Subagent process exited with code ${inspection.exitCode} before completion evidence was recorded.`,
                inspection.exitCode,
              ),
            };
          }
          return {
            reason: "error",
            exitCode: 1,
            errorMessage:
              inspection.kind === "missing"
                ? "Subagent block disappeared before completion evidence was recorded."
                : "Subagent program ended before completion evidence was recorded.",
          };
        }
      }

      options.onTick?.(Math.floor((Date.now() - startedAt) / 1000));
      await wakeGate.wait(options.intervalMs, signal);
    }
  } finally {
    unsubscribe?.();
  }
}
