import { execFile } from "node:child_process";

export type RexErrorKind =
  | "not_found" | "session_not_found" | "conflict" | "bad_request"
  | "timeout" | "aborted" | "unavailable" | "error";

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
}

export class RexCliError extends Error {
  readonly kind: RexErrorKind;
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(
    message: string,
    kind: RexErrorKind,
    { exitCode = null, stderr = "", cause }: { exitCode?: number | null; stderr?: string; cause?: unknown } = {},
  ) {
    super(message, { cause });
    this.name = "RexCliError";
    this.kind = kind;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export function getRexBin(): string {
  return process.env.REX_BIN?.trim() || "rex";
}

export function classifyRexErrorText(text: string): RexErrorKind {
  if (/session_not_found|session not found|no such session/i.test(text)) return "session_not_found";
  if (/enoent|connection refused|no server|could not connect/i.test(text)) return "unavailable";
  if (/not_found|not found|no matching (block|window)|no such block|unknown (block|session)/i.test(text)) {
    return "not_found";
  }
  if (/conflict/i.test(text)) return "conflict";
  if (/bad_request/i.test(text)) return "bad_request";
  return "error";
}

export function createNodeRexExecutor(binProvider: () => string = getRexBin): RexExecutor {
  return {
    exec(args, { timeoutMs = 10_000, signal, stdin } = {}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new RexCliError("Rex command aborted", "aborted", { cause: signal.reason }));
          return;
        }
        const child = execFile(binProvider(), args, {
          signal, timeout: Math.max(0, timeoutMs), maxBuffer: 10 * 1024 * 1024, killSignal: "SIGKILL",
        }, (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout, stderr, exitCode: 0 });
            return;
          }
          const detail = stderr.trim() || stdout.trim() || error.message;
          const exitCode = typeof error.code === "number" ? error.code : null;
          const meta = { exitCode, stderr, cause: error };
          if (error.code === "ABORT_ERR") reject(new RexCliError("Rex command aborted", "aborted", meta));
          else if (error.killed && error.signal === "SIGKILL") {
            reject(new RexCliError(`Rex command timed out after ${timeoutMs}ms`, "timeout", meta));
          } else {
            const kind = error.code === "ENOENT" ? "unavailable" : classifyRexErrorText(detail);
            reject(new RexCliError(`rex ${args[0] ?? ""} failed: ${detail}`, kind, meta));
          }
        });
        child.stdin?.on("error", () => { /* Rex may exit before reading stdin. */ });
        child.stdin?.end(stdin);
      });
    },
  };
}

interface RexWhoami {
  session_id?: string;
  block_id?: string;
}

interface RexSessionSummary {
  session_id: string;
  label?: string;
}

export interface RexSessionView {
  windows: Array<{
    window_id: string;
    layers?: Array<{ blocks?: Array<{ block_id: string }> }>;
  }>;
}

export interface RexBlockProcessInfo {
  last_exit?: { exit_code?: number } | number | null;
  foreground?: { name?: string } | null;
}

function parseJson<T>(raw: string, context: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (cause) {
    throw new RexCliError(`Invalid JSON from rex ${context}: ${raw.trim().slice(0, 200)}`, "error", { cause });
  }
}

function sessionArgs(sessionId: string | undefined): string[] {
  return sessionId ? ["-s", sessionId] : [];
}

export class RexClient {
  private readonly executor: RexExecutor;

  constructor(executor: RexExecutor = createNodeRexExecutor()) {
    this.executor = executor;
  }

  async whoami(options?: RexExecOptions): Promise<RexWhoami> {
    const { stdout } = await this.executor.exec(["whoami", "--json"], options);
    return parseJson(stdout, "whoami");
  }

  async listSessions(options?: RexExecOptions): Promise<RexSessionSummary[]> {
    const { stdout } = await this.executor.exec(["ls", "--json"], options);
    const { sessions } = parseJson<{ sessions?: RexSessionSummary[] }>(stdout, "ls");
    return Array.isArray(sessions) ? sessions : [];
  }

  async apiCall<T = unknown>(
    sessionId: string | undefined, method: string, args: Record<string, unknown> = {}, options?: RexExecOptions,
  ): Promise<T> {
    const { stdout } = await this.executor.exec(["api", "call", ...sessionArgs(sessionId), method, "-"], {
      ...options, stdin: JSON.stringify(args),
    });
    return parseJson(stdout, `api call ${method}`);
  }

  sessionView(sessionId: string, options?: RexExecOptions): Promise<RexSessionView> {
    return this.apiCall(sessionId, "session.view", {}, options);
  }

  async blockCall<T = unknown>(
    sessionId: string | undefined, blockId: string, method: string,
    args?: Record<string, unknown>, options?: RexExecOptions,
  ): Promise<T> {
    const cliArgs = ["block", "call", ...sessionArgs(sessionId), "-b", blockId, method];
    if (args !== undefined) cliArgs.push("-");
    const { stdout } = await this.executor.exec(cliArgs, {
      ...options, stdin: args === undefined ? options?.stdin : JSON.stringify(args),
    });
    return parseJson(stdout, `block call ${method}`);
  }

  getBlockProcess(sessionId: string | undefined, blockId: string, options?: RexExecOptions): Promise<RexBlockProcessInfo> {
    return this.blockCall(sessionId, blockId, "process", undefined, options);
  }

  async captureBlock(
    sessionId: string | undefined, blockId: string, options?: RexExecOptions & { lines?: number },
  ): Promise<string> {
    const { stdout } = await this.executor.exec(
      ["capture", ...sessionArgs(sessionId), "-b", blockId, "--trim", "--unwrap"], options,
    );
    const lines = options?.lines;
    return lines && lines > 0 ? stdout.replace(/\r?\n$/, "").split(/\r?\n/).slice(-lines).join("\n") : stdout;
  }

  async sendText(sessionId: string | undefined, blockId: string, text: string, options?: RexExecOptions): Promise<void> {
    await this.executor.exec(["send", ...sessionArgs(sessionId), "-b", blockId], { ...options, stdin: text });
  }

  async sendKey(sessionId: string | undefined, blockId: string, key: string, options?: RexExecOptions): Promise<void> {
    await this.executor.exec(["send-key", ...sessionArgs(sessionId), "-b", blockId, key], options);
  }

  async focusBlock(sessionId: string, blockId: string, options?: RexExecOptions): Promise<void> {
    await this.apiCall(sessionId, "session.focus_block", { block_id: blockId }, options);
  }

  async closeBlock(sessionId: string | undefined, blockId: string, options?: RexExecOptions): Promise<void> {
    await this.executor.exec(["block", "close", ...sessionArgs(sessionId), blockId], options);
  }

  async killSession(sessionId: string, options?: RexExecOptions): Promise<void> {
    await this.executor.exec(["kill", sessionId], options);
  }
}

export type BlockInspection =
  | { kind: "present"; observedAt: number; alive: boolean; ended: boolean; exitCode?: number; foregroundName?: string }
  | { kind: "missing" }
  | { kind: "unavailable"; error: string };

export function extractLastExitCode(info: RexBlockProcessInfo | undefined): number | undefined {
  const exit = info?.last_exit;
  if (typeof exit === "number") return exit;
  return typeof exit?.exit_code === "number" ? exit.exit_code : undefined;
}

export async function inspectRexBlock(
  client: Pick<RexClient, "getBlockProcess">, sessionId: string | undefined, blockId: string,
  options?: RexExecOptions,
): Promise<BlockInspection> {
  try {
    const info = await client.getBlockProcess(sessionId, blockId, { timeoutMs: 4_000, ...options });
    if (!info || typeof info !== "object" || Array.isArray(info)) {
      return { kind: "unavailable", error: "Invalid Rex process response" };
    }
    const exitCode = extractLastExitCode(info);
    const ended = exitCode !== undefined;
    return {
      kind: "present", observedAt: Date.now(), alive: !ended, ended,
      ...(ended ? { exitCode } : {}),
      ...(typeof info.foreground?.name === "string" ? { foregroundName: info.foreground.name } : {}),
    };
  } catch (error) {
    if (error instanceof RexCliError && (error.kind === "not_found" || error.kind === "session_not_found")) {
      return { kind: "missing" };
    }
    return { kind: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}
