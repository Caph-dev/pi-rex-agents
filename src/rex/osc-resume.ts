import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getRexAgentsConfigDir } from "../core/config.ts";

const MAX_SEQUENCE_BYTES = 2048;
const MAX_ARGV_ELEMENTS = 64;
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;

export interface Osc7577Command {
  argv: readonly string[];
  cwd?: string;
}

export interface Osc7577Sender {
  pid: number;
  time: number;
  token: string;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/;

function isValidText(value: string): boolean {
  return !LONE_SURROGATE.test(value) && !CONTROL_CHAR.test(value);
}

function isValidProgram(program: string): boolean {
  if (!program) return false;
  const isBareName = !program.startsWith("-") && !/[\\/]/.test(program);
  return isBareName || isAbsolute(program);
}

function computeMac(body: string, token: string): string {
  return createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex");
}

/**
 * Format an OSC 7577 Program Resume Protocol report.
 * Returns undefined if the command violates protocol limits or constraints.
 * Spec: https://www.superlogical.com/rex/docs/build/program-resume
 */
export function formatOsc7577Report(
  command: Osc7577Command,
  sender: Osc7577Sender,
): string | undefined {
  if (!sender.token || !Number.isInteger(sender.pid) || sender.pid <= 0) return undefined;
  if (!Number.isInteger(sender.time) || sender.time <= 0) return undefined;
  if (command.argv.length === 0 || command.argv.length > MAX_ARGV_ELEMENTS) return undefined;
  if (!isValidProgram(command.argv[0])) return undefined;
  if (!command.argv.every(isValidText)) return undefined;
  if (command.cwd !== undefined && (!isAbsolute(command.cwd) || !isValidText(command.cwd))) {
    return undefined;
  }

  const encodedArgv = command.argv.map((arg) => Buffer.from(arg, "utf8").toString("base64")).join(",");
  const pairs = [`pid=${sender.pid}`, `time=${sender.time}`, `argv=${encodedArgv}`];
  if (command.cwd !== undefined) {
    pairs.push(`cwd=${Buffer.from(command.cwd, "utf8").toString("base64")}`);
  }
  const body = pairs.join(":");
  const mac = computeMac(body, sender.token);
  const seq = `\x1b]7577;${body}:mac=${mac}\x1b\\`;
  return Buffer.byteLength(seq, "utf8") <= MAX_SEQUENCE_BYTES ? seq : undefined;
}

/** Format an OSC 7577 clear report (`clear=1`). */
export function formatOsc7577Clear(sender: Osc7577Sender): string | undefined {
  if (!sender.token || !Number.isInteger(sender.pid) || sender.pid <= 0) return undefined;
  if (!Number.isInteger(sender.time) || sender.time <= 0) return undefined;
  const body = `pid=${sender.pid}:time=${sender.time}:clear=1`;
  const mac = computeMac(body, sender.token);
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

/**
 * Pi 1.7.0 natively takes `OSC7577_TOKEN` in main.js before extensions load.
 * For disposable subagent blocks (where Rex sets a fresh `OSC7577_TOKEN` on the
 * child bash process), unset it unless the child is a retained worktree session
 * with `resumeWorktrees` enabled.
 */
export function shouldUnsetOsc7577ForChild(options: {
  worktree: boolean;
  persistent: boolean;
  resumeWorktrees: boolean;
}): boolean {
  if (options.worktree && options.resumeWorktrees) return false;
  return true;
}

function realDirectory(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code !== "ENOENT") throw error;
    const parent = dirname(resolved);
    if (parent === resolved) throw error;
    return join(realDirectory(parent), basename(resolved));
  }
}

export function getRexWorktreesDir(agentDir?: string): string {
  return realDirectory(join(getRexAgentsConfigDir(agentDir), "worktrees"));
}

/**
 * Rex `init.lua` rule for the worktree Pi resume command.
 * The reported argv is `pi --session <uuid>` with no flags.
 */
export function formatRexResumeTrustLua(agentDir?: string): string {
  const worktrees = getRexWorktreesDir(agentDir);
  return [
    'rex.set("resume.trust.pi_rex_worktree", {',
    '  command = { "pi", "--session", rex.match.uuid },',
    `  dir = ${JSON.stringify(worktrees)},`,
    "})",
  ].join("\n");
}
