import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";
import { RexSurfaceProvider } from "../../src/rex/surface.ts";

export type FreshMachineRun =
  | { evidence: "not rerun" }
  | { evidence: "observed"; reachesFirstResult: boolean; commit: string }
  | { evidence: "inferred"; reachesFirstResult: boolean; because: string };

export type BaselineRecord = {
  readmePath: "README.md";
  firstChildCommand: { line: number; text: string };
  codeTerms: readonly string[];
  configKeys: readonly string[];
  rexAgentParams: readonly string[];
  freshMachine: {
    thisRun: FreshMachineRun;
    prior: {
      evidence: "observed";
      reachesFirstResult: false;
      commit: "0bd3ba8";
      source: "https://github.com/Caph-dev/pi-rex-agents/issues/1";
    };
  };
};

const PRIOR = {
  evidence: "observed",
  reachesFirstResult: false,
  commit: "0bd3ba8",
  source: "https://github.com/Caph-dev/pi-rex-agents/issues/1",
} as const satisfies BaselineRecord["freshMachine"]["prior"];

const CHILD_COMMAND = /^\/rex-agent\s+(\S+)/;
const CONFIG_HEADING = "## Configuration keys";
const CONFIG_MARKER = "<!-- config-reference -->";

function readReadme(repoRoot: string): string {
  const path = join(repoRoot, "README.md");
  if (!existsSync(path)) throw new Error(`README.md is missing at ${path}`);
  const text = readFileSync(path, "utf8");
  if (!text.trim()) throw new Error("README.md is empty");
  return text;
}

export function findFirstChildCommand(readme: string, label = "README.md"): { line: number; text: string } {
  const lines = readme.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const text = (lines[i] ?? "").trim();
    const match = CHILD_COMMAND.exec(text);
    if (match?.[1] && match[1] !== "list") return { line: i + 1, text };
  }
  throw new Error(`${label} has no /rex-agent command other than list`);
}

function remember(terms: string[], seen: Set<string>, term: string): void {
  if (!term || seen.has(term)) return;
  seen.add(term);
  terms.push(term);
}

export function codeTermsBefore(readme: string, cutLine: number): string[] {
  const lines = readme.split(/\r?\n/);
  const terms: string[] = [];
  const seen = new Set<string>();
  let inFence = false;
  const last = Math.min(lines.length, cutLine - 1);
  for (let i = 0; i < last; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      for (const token of line.split(/\s+/)) remember(terms, seen, token);
      continue;
    }
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      if (match[1]) remember(terms, seen, match[1]);
    }
  }
  return terms;
}

function markedConfigBlock(readme: string): string | null {
  const parts = readme.split(CONFIG_MARKER);
  if (parts.length !== 3) return null;
  const body = parts[1] ?? "";
  if (!body.startsWith("\n") || !body.endsWith("\n")) return null;
  return body.slice(1, -1);
}

function keysFromConfigLines(block: string): string[] {
  const keys: string[] = [];
  for (const line of block.split("\n")) {
    if (!line.trim()) continue;
    const match = /`([^`]+)`/.exec(line);
    if (!match?.[1]) throw new Error(`config reference line is missing a key: ${line}`);
    keys.push(match[1]);
  }
  if (keys.length === 0) throw new Error("config reference is empty");
  return keys;
}

function userFacingConfigKeys(readme: string): string[] {
  const marked = markedConfigBlock(readme);
  if (marked !== null) return keysFromConfigLines(marked);
  const lines = readme.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === CONFIG_HEADING);
  if (start === -1) {
    throw new Error(`README.md is missing the "${CONFIG_HEADING}" heading`);
  }
  const keys: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^## /.test(line)) break;
    if (!/^- /.test(line)) continue;
    const match = /`([^`\n]+)`/.exec(line);
    if (!match?.[1]) throw new Error(`README.md configuration bullet is missing a key: ${line}`);
    keys.push(match[1]);
  }
  if (keys.length === 0) {
    throw new Error(`README.md "${CONFIG_HEADING}" list is empty`);
  }
  return keys;
}

type RegisteredTool = {
  name: string;
  parameters?: unknown;
};

function recordingPi(tools: RegisteredTool[]): ExtensionAPI {
  const allowed = new Set(["registerTool", "registerCommand", "registerMessageRenderer", "on", "events"]);
  const target = {
    registerTool(def: RegisteredTool) {
      tools.push({ name: def.name, parameters: def.parameters });
    },
    registerCommand() {},
    registerMessageRenderer() {},
    on() {
      return () => {};
    },
    events: {
      on() {
        return () => {};
      },
    },
  };
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(obj, prop, receiver);
      if (!allowed.has(prop)) throw new Error(`recording pi does not implement ${prop}`);
      return Reflect.get(obj, prop, receiver);
    },
  }) as unknown as ExtensionAPI;
}

function rexAgentParamNames(): string[] {
  const agentDir = mkdtempSync(join(tmpdir(), "rex-phase0-agent-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const tools: RegisteredTool[] = [];
    createRexAgentsExtension({
      agentDir,
      config: defaultRexAgentsConfig(),
      surface: new RexSurfaceProvider({ allowOutsideRex: true }),
    })(recordingPi(tools));
    const tool = tools.find((entry) => entry.name === "rex_agent");
    if (!tool) throw new Error("rex_agent registerTool was not called");
    const parameters = tool.parameters;
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) || !("properties" in parameters)) {
      throw new Error("rex_agent parameters are missing");
    }
    const properties = parameters.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
      throw new Error("rex_agent parameters.properties are missing");
    }
    const keys = Object.keys(properties);
    if (keys.length === 0) throw new Error("rex_agent parameters.properties are empty");
    return keys;
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
}

export function collectBaseline(repoRoot: string, thisRun: FreshMachineRun): BaselineRecord {
  const readme = readReadme(repoRoot);
  const firstChildCommand = findFirstChildCommand(readme);
  return {
    readmePath: "README.md",
    firstChildCommand,
    codeTerms: codeTermsBefore(readme, firstChildCommand.line),
    configKeys: userFacingConfigKeys(readme),
    rexAgentParams: rexAgentParamNames(),
    freshMachine: {
      thisRun,
      prior: PRIOR,
    },
  };
}

function thisRunFromArgv(argv: readonly string[]): FreshMachineRun | undefined {
  const args = argv.slice(2);
  if (args.length === 0) return { evidence: "not rerun" };
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag !== "--observed" && flag !== "--commit") return undefined;
    if (value === undefined || value.startsWith("--")) return undefined;
    if (flags.has(flag)) return undefined;
    flags.set(flag, value);
  }
  const observed = flags.get("--observed");
  const commit = flags.get("--commit");
  if (flags.size !== 2 || (observed !== "true" && observed !== "false") || !commit) return undefined;
  return {
    evidence: "observed",
    reachesFirstResult: observed === "true",
    commit,
  };
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const thisRun = thisRunFromArgv(process.argv);
  if (!thisRun) {
    process.stderr.write("baseline: pass both --observed <true|false> and --commit <sha>, or neither\n");
    process.exit(1);
  }
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
  process.stdout.write(`${JSON.stringify(collectBaseline(repoRoot, thisRun), null, 2)}\n`);
}
