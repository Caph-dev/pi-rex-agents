import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BlockInspection } from "../rex/client.ts";
import { NEXT_STEP_PI_BIN, appendNextStep } from "./host-text.ts";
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
  return input.failed || (input.requestedKeepOpen ?? (input.worktree || !input.closeOnDone));
}

export function getExitSidecarPath(sessionFile: string): string {
  return `${sessionFile}.exit`;
}

function writeJsonAtomic(path: string, payload: ExitSidecarPayload | ActivitySnapshot): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tmp, path);
}

export function writeExitSidecarAtomic(sessionFile: string, payload: ExitSidecarPayload): void {
  writeJsonAtomic(getExitSidecarPath(sessionFile), payload);
}

export function interpretExitSidecar(raw: unknown): CompletionResult {
  const invalid = (detail: string): CompletionResult => ({
    reason: "error", exitCode: 1, errorMessage: `Invalid subagent completion sidecar: ${detail}.`,
  });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("expected object");
  const payload = raw as Partial<ExitSidecarPayload>;
  const keepOpen = typeof payload.keepOpen === "boolean" ? { keepOpen: payload.keepOpen } : {};
  const summary = typeof payload.summary === "string" && payload.summary.trim()
    ? { summary: payload.summary.trim() } : {};
  switch (payload.type) {
    case "ping":
      return { reason: "ping", exitCode: 0, pingMessage: typeof payload.message === "string" ? payload.message : "", ...keepOpen };
    case "error": {
      const errorMessage = (typeof payload.errorMessage === "string" && payload.errorMessage.trim()) ||
        "Subagent exited with error (no errorMessage in sidecar).";
      return { reason: "error", exitCode: 1, errorMessage, ...summary, ...keepOpen };
    }
    case "done":
      return { reason: "done", exitCode: 0, ...summary, ...keepOpen };
    default:
      return invalid("unsupported type");
  }
}

export function consumeExitSidecar(sessionFile: string | undefined): CompletionResult | null {
  if (!sessionFile) return null;
  const path = getExitSidecarPath(sessionFile);
  try {
    const result = interpretExitSidecar(JSON.parse(readFileSync(path, "utf8")));
    rmSync(path, { force: true });
    return result;
  } catch {
    return null;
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
    const state = raw.state === "waiting"
      ? (raw.toolName === "grandchildren" ? "waiting-child" : "waiting-user")
      : ACTIVITY_STATES.find((state) => state === raw.state);
    if (!state) return null;
    return {
      ts: raw.ts, state,
      ...(typeof raw.runningChildId === "string" ? { runningChildId: raw.runningChildId } : {}),
      ...(typeof raw.toolName === "string" ? { toolName: raw.toolName } : {}),
      ...(typeof raw.turnCount === "number" ? { turnCount: raw.turnCount } : {}),
    };
  } catch {
    return null;
  }
}

export function writeActivitySnapshotAtomic(activityFile: string, snapshot: ActivitySnapshot): void {
  writeJsonAtomic(activityFile, snapshot);
}

export interface WaitForCompletionOptions {
  sessionFile?: string;
  sentinelFile?: string;
  activityFile?: string;
  intervalMs: number;
  disappearanceGraceMs?: number;
  inspectBlock?: () => Promise<BlockInspection>;
  onBlockInspection?: (inspection: BlockInspection, observedAt: number) => void;
  onActivitySnapshot?: (snapshot: ActivitySnapshot) => void;
  onTick?: () => void;
}

function processError(exitCode: number, message: string): CompletionResult {
  return { reason: "error", exitCode, errorMessage: exitCode === 127 ? appendNextStep(message, NEXT_STEP_PI_BIN) : message };
}

function checkCompletionArtifacts({ sessionFile, sentinelFile }: WaitForCompletionOptions): CompletionResult | null {
  const sidecar = consumeExitSidecar(sessionFile);
  if (sidecar || !sentinelFile) return sidecar;
  try {
    const text = readFileSync(sentinelFile, "utf8").trim();
    if (!/^\d+$/.test(text)) return null;
    // The child can publish a sidecar between the initial read and the shell's sentinel write.
    const raced = consumeExitSidecar(sessionFile);
    if (raced) return raced;
    const code = Number(text);
    return code === 0 ? { reason: "sentinel", exitCode: 0 }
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

    options.onTick?.();
    await sleep(options.intervalMs, undefined, { signal, ref: false });
  }
}
