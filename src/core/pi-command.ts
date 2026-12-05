import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "./config.ts";
import { shellQuote } from "./host-text.ts";
import type { AgentMode } from "./mode.ts";
import { resolveArtifactFileName, type PiToolPolicy } from "./session.ts";

type LaunchPolicy = Omit<PiToolPolicy, "version" | "owner">;

export type PiCommandOptions = {
  id: string;
  name: string;
  cwd: string;
  sessionFile: string;
  childEntryPath: string;
  artifactDir: string;
  localAgentDir?: string;
  mode: AgentMode;
  closeOnDone: boolean;
  depth: number;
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
      spawningDenied: boolean;
      worktree: boolean;
      agent?: string;
      acceptCommand?: string;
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

export function buildPiCommand(options: PiCommandOptions): {
  command: string;
  sentinelFile: string;
  activityFile: string;
  scriptPreamble: string;
  piToolPolicy: LaunchPolicy;
} {
  const { id, name, cwd, sessionFile, childEntryPath, artifactDir } = options;
  const contextDir = join(artifactDir, "context");
  mkdirSync(contextDir, { recursive: true, mode: 0o700 });

  const piToolPolicy: LaunchPolicy = options.kind === "resume"
    ? {
        tools: options.policy.tools,
        denyTools: options.policy.denyTools,
        spawningDenied: options.policy.spawningDenied,
        worktree: options.policy.worktree,
        agent: options.policy.agent,
      }
    : {
        tools: toolAllowlist(options.tools),
        denyTools: [...options.denyTools],
        spawningDenied: options.spawningDenied,
        worktree: options.worktree,
        agent: options.agent,
      };
  const piBin = process.env.PI_BIN?.trim() || "pi";
  const args = [piBin, "--session", sessionFile, "-e", childEntryPath, "--name", name];
  if (piToolPolicy.tools !== null) args.push("--tools", piToolPolicy.tools);

  const prompt = options.kind === "resume" ? options.message?.trim() : options.prompt;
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
    // Pi appends the first positional message to @file text. Keep skill commands separate.
    if (skills.length) args.push("", ...skills.map((skill) => `/skill:${skill}`));
  }
  if (prompt) {
    const fileName = options.kind === "resume" ? `resume-${id}.md` : resolveArtifactFileName(name, `-${id}.md`);
    const promptFile = join(contextDir, fileName);
    writeFileSync(promptFile, prompt, { mode: 0o600 });
    args.push(`@${promptFile}`);
  }

  const activityFile = join(artifactDir, `activity-${id}.json`);
  const sentinelFile = join(artifactDir, `sentinel-${id}.done`);
  const agentDir = options.localAgentDir && existsSync(options.localAgentDir)
    ? options.localAgentDir
    : process.env.PI_CODING_AGENT_DIR;
  const acceptCommand = options.kind === "launch" ? options.acceptCommand : undefined;
  const scriptPreamble = [
    ...(agentDir ? [`export PI_CODING_AGENT_DIR=${shellQuote(agentDir)}`] : []),
    "export PI_PROGRAM_STATUS=1",
    `export PI_DENY_TOOLS=${shellQuote(piToolPolicy.denyTools.join(","))}`,
    `export PI_REX_AGENT_ID=${shellQuote(id)}`,
    `export PI_REX_AGENT_NAME=${shellQuote(name)}`,
    ...(piToolPolicy.agent ? [`export PI_REX_AGENT_AGENT=${shellQuote(piToolPolicy.agent)}`] : []),
    `export PI_REX_AGENT_MODE=${options.mode}`,
    `export PI_REX_AGENT_CLOSE_ON_DONE=${options.closeOnDone ? "1" : "0"}`,
    `export PI_REX_AGENT_DEPTH=${options.depth}`,
    `export PI_REX_AGENT_SESSION=${shellQuote(sessionFile)}`,
    `export PI_REX_AGENT_ACTIVITY_FILE=${shellQuote(activityFile)}`,
    ...(acceptCommand ? [`export PI_REX_AGENT_ACCEPT_CMD=${shellQuote(acceptCommand)}`] : []),
  ].join("\n");
  const command = [
    `cd ${shellQuote(cwd)} && ${args.map(shellQuote).join(" ")}`,
    "__rex_exit=$?",
    `printf '%s\\n' "$__rex_exit" > ${shellQuote(sentinelFile)}`,
    'echo "__REX_AGENT_DONE_${__rex_exit}__"',
    'exit "$__rex_exit"',
  ].join("\n");
  return { command, sentinelFile, activityFile, scriptPreamble, piToolPolicy };
}
