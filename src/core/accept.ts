import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { encodeHostValue } from "./host-text.ts";

export interface AcceptSpec {
  run: string;
  timeoutMs?: number;
}

export type AcceptVerdict = "accepted" | "rejected" | "error" | "skipped" | "none";

export interface AcceptResult {
  verdict: AcceptVerdict;
  command?: string;
  exitCode?: number | null;
  output?: string;
  terminated?: boolean;
}

const DEFAULT_ACCEPT_TIMEOUT_MS = 120_000;
export const MAX_ACCEPT_TIMEOUT_MS = 2_147_483_647;
const KILL_ESCALATION_MS = 800;
const HARD_SETTLE_GRACE_MS = 600;
const MAX_ACCEPT_OUTPUT_CHARS = 3_000;

export function validateAcceptSpec(accept: AcceptSpec | undefined): AcceptSpec | undefined {
  if (!accept) return undefined;
  const run = accept.run?.trim();
  if (!run) throw new Error("accept.run must be a non-empty shell command.");
  if (
    accept.timeoutMs !== undefined &&
    (!Number.isInteger(accept.timeoutMs) || accept.timeoutMs < 1 || accept.timeoutMs > MAX_ACCEPT_TIMEOUT_MS)
  ) {
    throw new Error(`accept.timeoutMs must be an integer between 1 and ${MAX_ACCEPT_TIMEOUT_MS}.`);
  }
  return { run, ...(accept.timeoutMs !== undefined ? { timeoutMs: accept.timeoutMs } : {}) };
}

function isProcessAlive(pid: number, processGroup: boolean): boolean {
  try {
    process.kill(processGroup ? -pid : pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalProcessTree(pid: number | undefined, sig: NodeJS.Signals, processGroup: boolean): void {
  if (!pid) return;
  if (processGroup) {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to direct PID if group already gone.
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // ignore
  }
}

async function terminateProcessTree(pid: number | undefined, processGroup: boolean): Promise<boolean> {
  if (!pid) return true;
  signalProcessTree(pid, "SIGTERM", processGroup);
  const sigtermDeadline = Date.now() + KILL_ESCALATION_MS;
  while (Date.now() < sigtermDeadline) {
    if (!isProcessAlive(pid, processGroup)) return true;
    await sleep(25);
  }
  if (!isProcessAlive(pid, processGroup)) return true;
  signalProcessTree(pid, "SIGKILL", processGroup);
  const sigkillDeadline = Date.now() + HARD_SETTLE_GRACE_MS;
  while (Date.now() < sigkillDeadline) {
    if (!isProcessAlive(pid, processGroup)) return true;
    await sleep(25);
  }
  return !isProcessAlive(pid, processGroup);
}

export async function runAcceptCommand(
  command: string,
  cwd: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted?: boolean;
  terminated: boolean;
  error?: string;
}> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ACCEPT_TIMEOUT_MS) {
    return {
      exitCode: null,
      output: "",
      timedOut: false,
      terminated: true,
      error: `accept.timeoutMs must be an integer between 1 and ${MAX_ACCEPT_TIMEOUT_MS}.`,
    };
  }
  if (options?.signal?.aborted) {
    return { exitCode: null, output: "", timedOut: false, aborted: true, terminated: true, error: "Accept check aborted." };
  }

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let terminationPromise: Promise<boolean> | null = null;
    const useProcessGroup = process.platform !== "win32";
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn("/bin/bash", ["-lc", command], {
        cwd,
        detached: useProcessGroup,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        output: "",
        timedOut: false,
        terminated: true,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let output = "";
    const append = (chunk: Buffer | string) => {
      output += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (output.length > MAX_ACCEPT_OUTPUT_CHARS * 2) {
        output = output.slice(-MAX_ACCEPT_OUTPUT_CHARS);
      }
    };

    const tailOutput = () => output.trim().slice(-MAX_ACCEPT_OUTPUT_CHARS);

    const cleanup = () => {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (result: {
      exitCode: number | null;
      output: string;
      timedOut: boolean;
      aborted?: boolean;
      terminated: boolean;
      error?: string;
    }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const startTermination = () => {
      if (terminationPromise) return terminationPromise;
      clearTimeout(timer);
      terminationPromise = terminateProcessTree(child.pid, useProcessGroup).then((terminated) => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({
          exitCode: null,
          output: tailOutput(),
          timedOut,
          terminated,
          ...(aborted ? { aborted: true } : {}),
        });
        return terminated;
      });
      return terminationPromise;
    };

    const onAbort = () => {
      aborted = true;
      void startTermination();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void startTermination();
    }, timeoutMs);
    timer.unref?.();

    options?.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    child.on("error", (error) => {
      finish({
        exitCode: null,
        output: tailOutput(),
        timedOut: false,
        terminated: true,
        error: error.message,
      });
    });

    child.on("close", (code) => {
      if (terminationPromise) {
        void terminationPromise.then((terminated) => {
          finish({
            exitCode: code,
            output: tailOutput(),
            timedOut,
            terminated,
            ...(aborted ? { aborted: true } : {}),
          });
        });
        return;
      }
      const groupDead = !useProcessGroup || !child.pid || !isProcessAlive(child.pid, true);
      finish({
        exitCode: code,
        output: tailOutput(),
        timedOut,
        terminated: groupDead,
        ...(aborted ? { aborted: true } : {}),
      });
    });
  });
}

export async function verifyAcceptInParent(options: {
  accept?: AcceptSpec;
  cwd: string;
  childOutcome: "completed" | "failed" | "cancelled" | "help-request";
  signal?: AbortSignal;
}): Promise<AcceptResult> {
  if (!options.accept || !options.accept.run.trim()) {
    return { verdict: "none", terminated: true };
  }
  const command = options.accept.run.trim();
  if (options.childOutcome !== "completed") {
    return { verdict: "skipped", command, terminated: true };
  }

  const res = await runAcceptCommand(command, options.cwd, {
    timeoutMs: options.accept.timeoutMs,
    signal: options.signal,
  });

  if (res.aborted) {
    if (!res.terminated) {
      return {
        verdict: "error",
        command,
        exitCode: res.exitCode,
        terminated: false,
        output: "Accept check abort did not confirm process-group termination.",
      };
    }
    return { verdict: "skipped", command, terminated: true };
  }

  if (res.error || res.timedOut) {
    return {
      verdict: "error",
      command,
      exitCode: res.exitCode,
      terminated: res.terminated,
      output: res.timedOut
        ? `Accept check timed out${res.terminated ? "" : " (process group termination unconfirmed)"}${res.output ? `:\n${res.output}` : "."}`
        : `${res.error ?? "Accept check failed to execute"}`.trim(),
    };
  }

  if (res.exitCode === 0) {
    return {
      verdict: "accepted",
      command,
      exitCode: 0,
      terminated: res.terminated,
      ...(res.output ? { output: res.output } : {}),
    };
  }

  return {
    verdict: "rejected",
    command,
    exitCode: res.exitCode,
    terminated: res.terminated,
    output: res.output || `Exited with status ${res.exitCode}`,
  };
}

export function acceptHintText(command: string): string {
  return `Before finishing, verify your work passes: \`${command}\`.`;
}

export function formatAcceptLine(result: AcceptResult): string {
  if (result.verdict === "none") return "Check: none";
  if (result.verdict === "skipped") return `Check: skipped (${encodeHostValue(result.command ?? "", 120)})`;
  if (result.verdict === "accepted") return `Check: accepted (${encodeHostValue(result.command ?? "", 120)})`;
  return `Check: ${result.verdict} (exit=${result.exitCode ?? "null"}, cmd=${encodeHostValue(result.command ?? "", 120)})`;
}

export function formatAcceptFailureMessage(result: AcceptResult): string {
  const header = `Accept check ${result.verdict} (exit=${result.exitCode ?? "null"}): ${result.command ?? ""}`.trim();
  return result.output ? `${header}\n\n${result.output}` : header;
}
