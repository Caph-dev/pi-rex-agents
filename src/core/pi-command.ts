import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ThinkingLevel } from "./config.ts";
import { shellQuote } from "./host-text.ts";
import type { AgentMode } from "./mode.ts";
import { resolveArtifactFileName, type PiToolPolicy } from "./session.ts";

type LaunchPolicy = Omit<PiToolPolicy, "version" | "owner">;

export type PiCommandOptions = {
  id: string;
  name: string;
  cwd: string;
  parentCwd?: string;
  sessionFile: string;
  initialSessionBytes?: number;
  childEntryPath: string;
  artifactDir: string;
  localAgentDir?: string;
  mode: AgentMode;
  closeOnDone: boolean;
  depth: number;
  acceptCommand?: string;
  acceptTimeoutMs?: number;
} & (
  | {
      kind: "launch";
      prompt: string;
      model?: string;
      thinking?: ThinkingLevel;
      fork?: boolean;
      identity?: string;
      systemPromptMode?: "append" | "replace";
      skills?: string;
      tools?: string;
      denyTools: ReadonlySet<string>;
      worktree: boolean;
      agent?: string;
      disableModelInvocation?: boolean;
    }
  | { kind: "resume"; message?: string; policy: PiToolPolicy }
);

function splitList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

function toolAllowlist(tools: string | undefined): string | null {
  const requested = splitList(tools);
  return requested.length ? [...new Set([...requested, "rex_agent_done", "rex_agent_ping"])].join(",") : null;
}

export function resolvePiBin(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  const raw = env.PI_BIN?.trim();
  if (!raw) return "pi";
  if ((raw.includes("/") || raw.includes("\\")) && !isAbsolute(raw)) {
    return resolve(cwd, raw);
  }
  return raw;
}

export function buildPiCommand(options: PiCommandOptions): {
  command: string;
  exitSidecarFile: string;
  sentinelFile: string;
  activityFile: string;
  scriptPreamble: string;
  piToolPolicy: LaunchPolicy;
} {
  const { id, name, cwd, sessionFile, childEntryPath, artifactDir } = options;
  const contextDir = join(artifactDir, "context");
  mkdirSync(contextDir, { recursive: true, mode: 0o700 });

  let piToolPolicy: LaunchPolicy;
  if (options.kind === "resume") {
    const { version: _version, owner: _owner, ...rest } = options.policy;
    piToolPolicy = rest;
  } else {
    piToolPolicy = {
      tools: toolAllowlist(options.tools),
      denyTools: [...options.denyTools],
      worktree: options.worktree,
      ...(options.agent ? { agent: options.agent } : {}),
      cwd,
      mode: options.mode,
      ...(options.disableModelInvocation ? { disableModelInvocation: true } : {}),
    };
  }

  const piBin = resolvePiBin(process.env, options.parentCwd ?? process.cwd());
  const args = [piBin, "--session", sessionFile, "-e", childEntryPath, "--name", name];
  if (piToolPolicy.tools !== null) args.push("--tools", piToolPolicy.tools);

  const prompt = options.kind === "resume" ? options.message?.trim() : options.prompt;
  let preludeTurns = 0;
  if (options.kind === "launch") {
    if (options.model) args.push("--model", options.model);
    if (options.thinking) args.push("--thinking", options.thinking);
    if (!options.fork && options.identity?.trim()) {
      const flag = options.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
      const spFile = join(contextDir, resolveArtifactFileName(name, `-${id}-sysprompt.md`));
      writeFileSync(spFile, options.identity, { mode: 0o600 });
      args.push(flag, spFile);
    }

    const skills = splitList(options.skills);
    if (skills.length > 0 && prompt) {
      // Load skills BEFORE executing the task prompt: Pi expands `/skill:<name> <args>` in-place.
      for (const skill of skills.slice(0, -1)) {
        args.push(`/skill:${skill}`);
      }
      preludeTurns = skills.length - 1;
      const lastSkill = skills.at(-1)!;
      args.push(`/skill:${lastSkill} ${prompt}`);
    } else if (skills.length > 0) {
      args.push(...skills.map((skill) => `/skill:${skill}`));
    } else if (prompt) {
      const promptFile = join(contextDir, resolveArtifactFileName(name, `-${id}.md`));
      writeFileSync(promptFile, prompt, { mode: 0o600 });
      args.push(`@${promptFile}`);
    }
  } else if (prompt) {
    const promptFile = join(contextDir, `resume-${id}.md`);
    writeFileSync(promptFile, prompt, { mode: 0o600 });
    args.push(`@${promptFile}`);
  }

  const exitSidecarFile = join(artifactDir, `exit-${id}.json`);
  const activityFile = join(artifactDir, `activity-${id}.json`);
  const sentinelFile = join(artifactDir, `sentinel-${id}.done`);
  const agentDir = options.localAgentDir && existsSync(options.localAgentDir)
    ? options.localAgentDir
    : process.env.PI_CODING_AGENT_DIR;
  const acceptCommand = options.acceptCommand;
  const acceptTimeoutMs = options.acceptTimeoutMs;
  const scriptPreamble = [
    ...(agentDir ? [`export PI_CODING_AGENT_DIR=${shellQuote(agentDir)}`] : []),
    `export PI_DENY_TOOLS=${shellQuote(piToolPolicy.denyTools.join(","))}`,
    `export PI_REX_AGENT_ID=${shellQuote(id)}`,
    `export PI_REX_AGENT_NAME=${shellQuote(name)}`,
    ...(piToolPolicy.agent ? [`export PI_REX_AGENT_AGENT=${shellQuote(piToolPolicy.agent)}`] : []),
    `export PI_REX_AGENT_MODE=${options.mode}`,
    `export PI_REX_AGENT_CLOSE_ON_DONE=${options.closeOnDone ? "1" : "0"}`,
    `export PI_REX_AGENT_DEPTH=${options.depth}`,
    `export PI_REX_AGENT_SESSION=${shellQuote(sessionFile)}`,
    `export PI_REX_AGENT_EXIT_FILE=${shellQuote(exitSidecarFile)}`,
    `export PI_REX_AGENT_ACTIVITY_FILE=${shellQuote(activityFile)}`,
    ...(options.initialSessionBytes ? [`export PI_REX_AGENT_SESSION_OFFSET=${options.initialSessionBytes}`] : []),
    ...(preludeTurns > 0 ? [`export PI_REX_AGENT_PRELUDE_TURNS=${preludeTurns}`] : []),
    ...(piToolPolicy.worktree ? ["export PI_REX_AGENT_WORKTREE=1"] : []),
    ...(acceptCommand ? [`export PI_REX_AGENT_ACCEPT_CMD=${shellQuote(acceptCommand)}`] : []),
    ...(acceptCommand && acceptTimeoutMs ? [`export PI_REX_AGENT_ACCEPT_TIMEOUT_MS=${acceptTimeoutMs}`] : []),
  ].join("\n");
  const command = [
    `cd ${shellQuote(cwd)} && ${args.map(shellQuote).join(" ")}`,
    "__rex_exit=$?",
    `printf '%s\\n' "$__rex_exit" > ${shellQuote(sentinelFile)}`,
    'exit "$__rex_exit"',
  ].join("\n");
  return { command, exitSidecarFile, sentinelFile, activityFile, scriptPreamble, piToolPolicy };
}
