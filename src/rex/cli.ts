import { spawn, type ChildProcess } from "node:child_process";

export type RexErrorKind =
  | "not_found"
  | "session_not_found"
  | "conflict"
  | "bad_request"
  | "timeout"
  | "aborted"
  | "unavailable"
  | "error";

export interface RexExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  stdin?: string;
}

export interface RexExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface RexExecutor {
  exec(args: readonly string[], options?: RexExecOptions): Promise<RexExecResult>;
  spawnStream(args: readonly string[], options?: { signal?: AbortSignal }): ChildProcess;
}

export class RexCliError extends Error {
  readonly kind: RexErrorKind;
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(
    message: string,
    kind: RexErrorKind,
    options?: { exitCode?: number | null; stderr?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RexCliError";
    this.kind = kind;
    this.exitCode = options?.exitCode ?? null;
    this.stderr = options?.stderr ?? "";
  }
}

export interface RexWhoami {
  account?: string;
  endpoint?: string;
  pid?: number;
  instance_id?: string;
  host_id?: string;
  rex_version?: string;
  api_revision?: number;
  session_count?: number;
  session_id?: string;
  window_id?: string;
  block_id?: string;
}

export interface RexSessionSummary {
  session_id: string;
  label?: string;
}

export interface RexWindowBlock {
  block_id: string;
  label?: string;
  creator_name?: string;
  flavor?: string;
  host_id?: string;
  owner?: string;
}

export interface RexWindowLayer {
  layer_id: string;
  kind?: string;
  blocks: RexWindowBlock[];
}

export interface RexWindowView {
  window_id: string;
  label?: string;
  focused_block_id?: string;
  layers?: RexWindowLayer[];
}

export interface RexSessionView {
  revision?: number;
  session_id: string;
  label?: string;
  active_window_id?: string;
  windows: RexWindowView[];
}

export interface RexBlockLastExit {
  exit_code: number;
  error?: string;
}

export interface RexBlockProcessInfo {
  last_exit?: RexBlockLastExit | number | null;
  child?: {
    pid?: number;
    name?: string;
    path?: string;
  } | null;
  foreground?: {
    pid?: number;
    name?: string;
    path?: string;
    argv0?: string;
    cwd?: string;
  } | null;
  ancestors?: Array<{
    pid?: number;
    name?: string;
    cwd?: string;
  }>;
  home?: string;
}

export interface RexProgramStatusRecord {
  id?: string;
  state?: string;
  kind?: string;
  progress?: number;
  app?: string;
  effective_app?: string;
  title?: string;
  msg?: string;
  updated_at?: string;
  owner?: {
    pid?: number;
    name?: string;
  };
}

export interface RexProgramStatusResponse {
  records?: RexProgramStatusRecord[];
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;

export function getRexBin(): string {
  return process.env.REX_BIN?.trim() || "rex";
}

export function classifyRexErrorText(text: string): RexErrorKind {
  const lower = text.toLowerCase();
  if (lower.includes("session_not_found") || lower.includes("session not found") || lower.includes("no such session")) {
    return "session_not_found";
  }
  if (
    lower.includes("not_found") ||
    lower.includes("not found") ||
    lower.includes("no matching block") ||
    lower.includes("no such block") ||
    lower.includes("no matching window") ||
    lower.includes("unknown block") ||
    lower.includes("unknown session")
  ) {
    return "not_found";
  }
  if (lower.includes("conflict")) return "conflict";
  if (lower.includes("bad_request")) return "bad_request";
  if (
    lower.includes("enoent") ||
    lower.includes("connection refused") ||
    lower.includes("no server") ||
    lower.includes("could not connect")
  ) {
    return "unavailable";
  }
  return "error";
}

export function createNodeRexExecutor(binProvider: () => string = getRexBin): RexExecutor {
  return {
    exec(args, options) {
      const bin = binProvider();
      const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const signal = options?.signal;

      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new RexCliError("Rex command aborted", "aborted", { cause: signal.reason }));
          return;
        }

        let settled = false;
        let timedOut = false;
        let aborted = false;
        let child: ChildProcess;

        try {
          child = spawn(bin, [...args], {
            stdio: [options?.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
          });
        } catch (error) {
          reject(
            new RexCliError(
              `Failed to spawn ${bin}: ${error instanceof Error ? error.message : String(error)}`,
              "unavailable",
              { cause: error },
            ),
          );
          return;
        }

        let stdout = "";
        let stderr = "";
        let totalBytes = 0;

        const cleanup = () => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };

        const killChild = () => {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore already-exited
          }
        };

        const onAbort = () => {
          aborted = true;
          killChild();
        };

        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                timedOut = true;
                killChild();
              }, timeoutMs)
            : undefined;
        timer?.unref?.();

        signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          totalBytes += Buffer.byteLength(text, "utf8");
          if (totalBytes <= MAX_CAPTURE_BYTES) {
            stdout += text;
          }
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          if (stderr.length < 64 * 1024) {
            stderr += text;
          }
        });

        child.on("error", (error: NodeJS.ErrnoException) => {
          if (settled) return;
          settled = true;
          cleanup();
          const kind: RexErrorKind = error.code === "ENOENT" ? "unavailable" : "error";
          reject(new RexCliError(`Rex CLI failed: ${error.message}`, kind, { cause: error }));
        });

        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          cleanup();

          if (aborted) {
            reject(new RexCliError("Rex command aborted", "aborted", { exitCode: code, stderr }));
            return;
          }
          if (timedOut) {
            reject(new RexCliError(`Rex command timed out after ${timeoutMs}ms`, "timeout", { exitCode: code, stderr }));
            return;
          }
          if (code !== 0) {
            const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
            reject(
              new RexCliError(`rex ${args[0] ?? ""} failed: ${detail}`, classifyRexErrorText(detail), {
                exitCode: code,
                stderr,
              }),
            );
            return;
          }

          resolve({ stdout, stderr, exitCode: code });
        });

        if (options?.stdin !== undefined && child.stdin) {
          child.stdin.on("error", () => {
            // ignore broken pipe if child exited early
          });
          child.stdin.end(options.stdin);
        }
      });
    },

    spawnStream(args, options) {
      const bin = binProvider();
      return spawn(bin, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
        signal: options?.signal,
      });
    },
  };
}

function parseJsonOutput<T>(raw: string, context: string): T {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new RexCliError(`Empty JSON output from rex ${context}`, "error");
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (error) {
    throw new RexCliError(
      `Invalid JSON from rex ${context}: ${trimmed.slice(0, 200)}`,
      "error",
      { cause: error },
    );
  }
}

export class RexClient {
  readonly executor: RexExecutor;

  constructor(executor: RexExecutor = createNodeRexExecutor()) {
    this.executor = executor;
  }

  async whoami(options?: RexExecOptions): Promise<RexWhoami> {
    const res = await this.executor.exec(["whoami", "--json"], options);
    return parseJsonOutput<RexWhoami>(res.stdout, "whoami");
  }

  async listSessions(options?: RexExecOptions): Promise<RexSessionSummary[]> {
    const res = await this.executor.exec(["ls", "--json"], options);
    const parsed = parseJsonOutput<{ sessions?: RexSessionSummary[] }>(res.stdout, "ls");
    return Array.isArray(parsed.sessions) ? parsed.sessions : [];
  }

  async apiCall<T = unknown>(
    sessionId: string | undefined,
    method: string,
    args: Record<string, unknown> = {},
    options?: RexExecOptions,
  ): Promise<T> {
    const cliArgs = ["api", "call"];
    if (sessionId) {
      cliArgs.push("-s", sessionId);
    }
    cliArgs.push(method, "-");
    const res = await this.executor.exec(cliArgs, {
      ...options,
      stdin: JSON.stringify(args),
    });
    return parseJsonOutput<T>(res.stdout, `api call ${method}`);
  }

  async sessionView(sessionId: string, options?: RexExecOptions): Promise<RexSessionView> {
    return this.apiCall<RexSessionView>(sessionId, "session.view", {}, options);
  }

  async blockCall<T = unknown>(
    sessionId: string | undefined,
    blockId: string,
    method: string,
    args?: Record<string, unknown>,
    options?: RexExecOptions,
  ): Promise<T> {
    const cliArgs = ["block", "call"];
    if (sessionId) cliArgs.push("-s", sessionId);
    cliArgs.push("-b", blockId, method);
    let stdin = options?.stdin;
    if (args !== undefined) {
      cliArgs.push("-");
      stdin = JSON.stringify(args);
    }
    const res = await this.executor.exec(cliArgs, { ...options, stdin });
    if (!res.stdout.trim()) return undefined as T;
    return parseJsonOutput<T>(res.stdout, `block call ${method}`);
  }

  async getBlockProcess(
    sessionId: string | undefined,
    blockId: string,
    options?: RexExecOptions,
  ): Promise<RexBlockProcessInfo> {
    return this.blockCall<RexBlockProcessInfo>(sessionId, blockId, "process", undefined, options);
  }

  async getProgramStatus(
    sessionId: string | undefined,
    blockId: string,
    options?: RexExecOptions,
  ): Promise<RexProgramStatusResponse> {
    return this.blockCall<RexProgramStatusResponse>(sessionId, blockId, "program_status", undefined, options);
  }

  async captureBlock(
    sessionId: string | undefined,
    blockId: string,
    options?: RexExecOptions & { lines?: number },
  ): Promise<string> {
    const cliArgs = ["capture"];
    if (sessionId) cliArgs.push("-s", sessionId);
    cliArgs.push("-b", blockId, "--trim", "--unwrap");
    const res = await this.executor.exec(cliArgs, options);
    const lines = options?.lines;
    if (typeof lines === "number" && lines > 0) {
      const split = res.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
      return split.slice(-lines).join("\n");
    }
    return res.stdout;
  }

  async sendText(
    sessionId: string | undefined,
    blockId: string,
    text: string,
    options?: RexExecOptions,
  ): Promise<void> {
    const cliArgs = ["send"];
    if (sessionId) cliArgs.push("-s", sessionId);
    cliArgs.push("-b", blockId);
    await this.executor.exec(cliArgs, { ...options, stdin: text });
  }

  async sendKey(
    sessionId: string | undefined,
    blockId: string,
    keys: string | readonly string[],
    options?: RexExecOptions,
  ): Promise<void> {
    const cliArgs = ["send-key"];
    if (sessionId) cliArgs.push("-s", sessionId);
    cliArgs.push("-b", blockId);
    if (Array.isArray(keys)) {
      cliArgs.push(...keys);
    } else {
      cliArgs.push(keys as string);
    }
    await this.executor.exec(cliArgs, options);
  }

  async setBlockLabel(
    sessionId: string,
    blockId: string,
    label: string,
    options?: RexExecOptions,
  ): Promise<void> {
    await this.apiCall(
      sessionId,
      "session.set_block_label",
      { block_id: blockId, label: label.slice(0, 128) },
      options,
    );
  }

  async setWindowLabel(
    sessionId: string,
    windowId: string,
    label: string,
    options?: RexExecOptions,
  ): Promise<void> {
    await this.apiCall(
      sessionId,
      "session.set_window_label",
      { window_id: windowId, label: label.slice(0, 128) },
      options,
    );
  }

  async focusBlock(
    sessionId: string,
    blockId: string,
    options?: RexExecOptions,
  ): Promise<void> {
    await this.apiCall(sessionId, "session.focus_block", { block_id: blockId }, options);
  }

  async closeBlock(
    sessionId: string | undefined,
    blockId: string,
    options?: RexExecOptions,
  ): Promise<void> {
    const cliArgs = ["block", "close"];
    if (sessionId) cliArgs.push("-s", sessionId);
    cliArgs.push(blockId);
    await this.executor.exec(cliArgs, options);
  }

  async killSession(sessionId: string, options?: RexExecOptions): Promise<void> {
    await this.executor.exec(["kill", sessionId], options);
  }

  spawnEvents(sessionId: string, options?: { signal?: AbortSignal }): ChildProcess {
    return this.executor.spawnStream(["events", "-s", sessionId, "--json"], options);
  }
}
