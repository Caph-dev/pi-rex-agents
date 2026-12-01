import { spawn } from "node:child_process";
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
}

const DEFAULT_ACCEPT_TIMEOUT_MS = 120_000;
const MAX_ACCEPT_OUTPUT_CHARS = 3_000;

export async function runAcceptCommand(
  command: string,
  cwd: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ exitCode: number | null; output: string; timedOut: boolean; error?: string }> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("/bin/bash", ["-lc", command], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        output: "",
        timedOut: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let output = "";
    const append = (chunk: Buffer | string) => {
      if (output.length >= MAX_ACCEPT_OUTPUT_CHARS * 2) return;
      output += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    options?.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: null,
        output: output.slice(-MAX_ACCEPT_OUTPUT_CHARS),
        timedOut: false,
        error: error.message,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        output: output.trim().slice(-MAX_ACCEPT_OUTPUT_CHARS),
        timedOut,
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
    return { verdict: "none" };
  }
  const command = options.accept.run.trim();
  if (options.childOutcome !== "completed") {
    return { verdict: "skipped", command };
  }

  const res = await runAcceptCommand(command, options.cwd, {
    timeoutMs: options.accept.timeoutMs,
    signal: options.signal,
  });

  if (res.error || res.timedOut) {
    return {
      verdict: "error",
      command,
      exitCode: res.exitCode,
      output: res.timedOut
        ? `Accept check timed out: ${res.output}`.trim()
        : `${res.error ?? "Accept check failed to execute"}`.trim(),
    };
  }

  if (res.exitCode === 0) {
    return {
      verdict: "accepted",
      command,
      exitCode: 0,
      ...(res.output ? { output: res.output } : {}),
    };
  }

  return {
    verdict: "rejected",
    command,
    exitCode: res.exitCode,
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
