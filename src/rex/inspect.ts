import type { ChildProcess } from "node:child_process";
import type { RexBlockProcessInfo, RexClient, RexProgramStatusRecord, RexProgramStatusResponse } from "./cli.ts";
import { RexCliError } from "./cli.ts";

export type BlockAgentStatus = "idle" | "working" | "blocked" | "done" | "error" | "unknown";

export type BlockInspection =
  | {
      kind: "present";
      observedAt: number;
      alive: boolean;
      ended: boolean;
      exitCode?: number;
      agentStatus: BlockAgentStatus;
      statusMessage?: string;
      app?: string;
      foregroundPid?: number;
      foregroundName?: string;
      childPid?: number;
    }
  | { kind: "missing" }
  | { kind: "unavailable"; error: string };

function normalizeAgentStatus(raw: string | undefined): BlockAgentStatus {
  if (
    raw === "idle" ||
    raw === "working" ||
    raw === "blocked" ||
    raw === "done" ||
    raw === "error"
  ) {
    return raw;
  }
  return "unknown";
}

function selectPrimaryStatusRecord(response: RexProgramStatusResponse | undefined): RexProgramStatusRecord | undefined {
  const records = response?.records;
  if (!Array.isArray(records) || records.length === 0) return undefined;
  const root = records.find((record) => record.id === undefined || record.id === "");
  return root ?? records[0];
}

export function extractLastExitCode(processInfo: RexBlockProcessInfo | undefined): number | undefined {
  const lastExit = processInfo?.last_exit;
  if (typeof lastExit === "number") return lastExit;
  if (lastExit && typeof lastExit === "object" && typeof lastExit.exit_code === "number") {
    return lastExit.exit_code;
  }
  return undefined;
}

export function interpretRexBlockState(
  processInfo: RexBlockProcessInfo | undefined,
  statusResponse: RexProgramStatusResponse | undefined,
  observedAt = Date.now(),
): BlockInspection {
  const exitCode = extractLastExitCode(processInfo);
  const ended = exitCode !== undefined;
  const record = selectPrimaryStatusRecord(statusResponse);
  const agentStatus = ended && record?.state !== "done" && record?.state !== "error"
    ? "unknown"
    : normalizeAgentStatus(record?.state);

  return {
    kind: "present",
    observedAt,
    alive: !ended,
    ended,
    ...(exitCode !== undefined ? { exitCode } : {}),
    agentStatus,
    ...(typeof record?.msg === "string" && record.msg ? { statusMessage: record.msg } : {}),
    ...(typeof (record?.effective_app ?? record?.app) === "string"
      ? { app: record?.effective_app ?? record?.app }
      : {}),
    ...(typeof processInfo?.foreground?.pid === "number"
      ? { foregroundPid: processInfo.foreground.pid }
      : {}),
    ...(typeof processInfo?.foreground?.name === "string"
      ? { foregroundName: processInfo.foreground.name }
      : {}),
    ...(typeof processInfo?.child?.pid === "number" ? { childPid: processInfo.child.pid } : {}),
  };
}

export async function inspectRexBlock(
  client: RexClient,
  sessionId: string | undefined,
  blockId: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<BlockInspection> {
  const timeoutMs = options?.timeoutMs ?? 4_000;
  try {
    const [procResult, statusResult] = await Promise.allSettled([
      client.getBlockProcess(sessionId, blockId, { timeoutMs, signal: options?.signal }),
      client.getProgramStatus(sessionId, blockId, { timeoutMs, signal: options?.signal }),
    ]);

    if (procResult.status === "rejected") {
      const err = procResult.reason;
      if (err instanceof RexCliError && (err.kind === "not_found" || err.kind === "session_not_found")) {
        return { kind: "missing" };
      }
      return {
        kind: "unavailable",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const statusResponse = statusResult.status === "fulfilled" ? statusResult.value : undefined;
    return interpretRexBlockState(procResult.value, statusResponse);
  } catch (error) {
    if (error instanceof RexCliError && (error.kind === "not_found" || error.kind === "session_not_found")) {
      return { kind: "missing" };
    }
    return {
      kind: "unavailable",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface RexStreamEvent {
  type: string;
  session_id?: string;
  window_id?: string;
  block_id?: string;
  name?: string;
  creator_name?: string;
  payload?: Record<string, unknown>;
  exit_code?: number;
}

export type RexBlockEventListener = (event: RexStreamEvent) => void;

/**
 * Watches `rex events -s <sessionId> --json` to accelerate completion and
 * program_status state transitions without replacing bounded polling.
 */
export class RexEventWatcher {
  private readonly client: RexClient;
  private readonly sessionId: string;
  private readonly listeners = new Map<string, Set<RexBlockEventListener>>();
  private child: ChildProcess | undefined;
  private disposed = false;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private backoffMs = 500;
  private buffer = "";

  constructor(client: RexClient, sessionId: string) {
    this.client = client;
    this.sessionId = sessionId;
  }

  start(): void {
    if (this.disposed || this.child) return;
    try {
      const child = this.client.spawnEvents(this.sessionId);
      this.child = child;
      this.buffer = "";

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        this.buffer += text;
        let newlineIdx = this.buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = this.buffer.slice(0, newlineIdx).trim();
          this.buffer = this.buffer.slice(newlineIdx + 1);
          if (line) {
            this.handleLine(line);
          }
          newlineIdx = this.buffer.indexOf("\n");
        }
      });

      child.on("error", () => {
        this.scheduleRestart();
      });

      child.on("close", () => {
        if (this.child === child) {
          this.child = undefined;
        }
        this.scheduleRestart();
      });
    } catch {
      this.scheduleRestart();
    }
  }

  subscribe(blockId: string, listener: RexBlockEventListener): () => void {
    let set = this.listeners.get(blockId);
    if (!set) {
      set = new Set();
      this.listeners.set(blockId, set);
    }
    set.add(listener);
    if (!this.child && !this.disposed) {
      this.start();
    }
    return () => {
      const current = this.listeners.get(blockId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(blockId);
      }
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.listeners.clear();
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.child = undefined;
    }
  }

  private scheduleRestart(): void {
    if (this.disposed || this.listeners.size === 0 || this.restartTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(10_000, this.backoffMs * 2);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.start();
    }, delay);
    this.restartTimer.unref?.();
  }

  private handleLine(line: string): void {
    let parsed: RexStreamEvent;
    try {
      parsed = JSON.parse(line) as RexStreamEvent;
    } catch {
      return;
    }
    this.backoffMs = 500;
    const blockId = parsed.block_id;
    if (!blockId) return;
    const set = this.listeners.get(blockId);
    if (!set || set.size === 0) return;

    const isRelevant =
      parsed.type === "block_closed" ||
      (parsed.type === "block_event" &&
        (parsed.name === "child_exited" ||
          parsed.name === "process_changed" ||
          parsed.name === "program_status_changed" ||
          parsed.name === "program_status_removed"));
    if (!isRelevant) return;

    for (const listener of [...set]) {
      try {
        listener(parsed);
      } catch {
        // isolate subscriber errors
      }
    }
  }
}
