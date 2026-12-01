import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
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

/**
 * Rex `init.lua` rule for the worktree Pi resume command.
 * `pi --session <uuid>` cannot match a command that also has `-e`.
 */
export function formatRexResumeTrustLua(): string {
  const childEntry = fileURLToPath(new URL("../extension/child.ts", import.meta.url));
  const worktrees = join(getRexAgentsConfigDir(), "worktrees");
  return [
    "-- Trust the worktree Pi resume command (add to ~/.config/rex/init.lua)",
    'rex.set("resume.trust.pi_worktree", {',
    `  command = { "pi", "--session", rex.match.uuid, "-e", ${JSON.stringify(childEntry)} },`,
    `  dir = ${JSON.stringify(worktrees)},`,
    "  flags = {",
    '    ["--tools"] = { "keep", values = 1 },',
    '    ["--append-system-prompt"] = { "keep", values = 1 },',
    '    ["--system-prompt"] = { "keep", values = 1 },',
    "  },",
    "})",
  ].join("\n");
}
