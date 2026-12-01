import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { acceptHintText } from "../core/accept.ts";
import { shellQuote } from "../core/host-text.ts";
import {
  appendSessionUserMessages,
  findLastAssistantMessage,
  resolveArtifactFileName,
  writeWorktreePiSession,
} from "../core/session.ts";
import type {
  BuiltHarnessCommand,
  HarnessDriver,
  HarnessResult,
  SubagentLaunchContext,
  SubagentResultContext,
} from "./types.ts";

const CHILD_CONTROL_TOOLS = ["rex_agent_done", "rex_agent_ping"] as const;

export function buildSubagentToolAllowlist(
  effectiveTools: string | undefined,
  persistentNotify = false,
): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (requested.length === 0) return null;

  const allow = new Set(requested);
  for (const tool of CHILD_CONTROL_TOOLS) {
    allow.add(tool);
  }
  if (persistentNotify) {
    allow.add("rex_agent_notify");
  }
  return [...allow].join(",");
}

function forkFollowUpText(modeHint: string | undefined, acceptCommand: string | undefined): string {
  const parts: string[] = [];
  const hint = modeHint?.trim() ?? "";
  if (hint) parts.push(hint);
  const accept = acceptCommand?.trim() ?? "";
  if (accept) parts.push(acceptHintText(accept));
  return parts.join("\n\n");
}

function worktreeUserText(context: SubagentLaunchContext): string {
  const skills = (context.skillsOverride ?? context.agentDefs?.skills ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);
  const prompt = context.identity?.trim() ?? "";
  const bodyParts =
    context.taskDelivery === "direct"
      ? [context.task]
      : [context.roleBlock, context.modeHint, context.task, context.summaryInstruction];
  const body = bodyParts.filter((part): part is string => Boolean(part && part.trim()));
  if (prompt.length > 0 && !body.some((part) => part.trim() === prompt)) {
    body.unshift(prompt);
  }
  const text = body.join("\n\n");
  const parts = [...skills, text].filter((part) => part.length > 0);
  if (parts.length === 0) return "";
  if (!parts[0]?.startsWith("/skill:")) return parts.join("\n\n");
  const [skill, ...rest] = parts;
  return rest.length > 0 ? `${skill} ${rest.join("\n\n")}` : skill;
}

function writeWorktreePiSettings(cwd: string, childEntryPath: string): void {
  const settingsPath = join(cwd, ".pi", "settings.json");
  mkdirSync(dirname(settingsPath), { recursive: true });
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Malformed JSON in ${settingsPath}: ${message}`, { cause: error });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid config in ${settingsPath}`);
    }
    settings = parsed as Record<string, unknown>;
  }
  settings.extensions = [childEntryPath];
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

export function buildPiPromptArgs(options: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skills = (options.effectiveSkills ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);
  const needsSeparator = options.taskDelivery === "artifact" && skills.length > 0;
  return [...(needsSeparator ? [""] : []), ...skills, options.taskArg];
}

export class PiHarnessDriver implements HarnessDriver {
  readonly id = "pi";
  readonly name = "Pi";
  readonly hasActivitySnapshots = true;
  readonly supportsTurnInterrupt = true;

  formatModel(plan: { model: string }): string {
    return plan.model;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const contextDir = join(context.artifactDir, "context");
    mkdirSync(contextDir, { recursive: true, mode: 0o700 });

    const effectiveTools = context.toolsOverride ?? context.agentDefs?.tools;
    const allowlist = buildSubagentToolAllowlist(
      effectiveTools,
      context.persistent && context.notify,
    );

    const worktreeCwd = context.isWorktree ? realpathSync(resolve(context.effectiveCwd)) : undefined;
    const forkHint =
      context.sessionMode === "fork" && context.taskDelivery === "direct"
        ? forkFollowUpText(context.modeHint, context.acceptCommand)
        : "";
    const worktreeSession = worktreeCwd
      ? writeWorktreePiSession({
          cwd: worktreeCwd,
          provider: context.runtimePlan.provider,
          modelId: context.runtimePlan.modelId,
          thinkingLevel: context.runtimePlan.thinking,
          taskText: worktreeUserText(context),
          hintText: forkHint,
          sessionMode: context.sessionMode,
          parentSessionFile: context.parentSessionFile,
        })
      : undefined;
    if (worktreeCwd) {
      writeWorktreePiSettings(worktreeCwd, context.childEntryPath);
    }
    const sessionFile = worktreeSession?.file ?? context.subagentSessionFile;
    const piBin = context.isWorktree ? "pi" : (process.env.PI_BIN?.trim() || "pi");
    const parts = [
      shellQuote(piBin),
      "--session",
      shellQuote(worktreeSession?.id ?? context.subagentSessionFile),
    ];
    if (!context.isWorktree) {
      parts.push("-e", shellQuote(context.childEntryPath));
      parts.push("--name", shellQuote(context.name.trim() || "rex-agent"));
    }

    if (allowlist !== null && !context.isWorktree) {
      parts.push("--tools", shellQuote(allowlist));
    }

    if (!context.isWorktree) {
      const formattedModel = this.formatModel(context.runtimePlan);
      if (formattedModel) {
        parts.push("--model", shellQuote(formattedModel));
      }
      if (context.runtimePlan.thinking) {
        parts.push("--thinking", shellQuote(context.runtimePlan.thinking));
      }
    }

    if (!context.isWorktree && context.identity && context.identity.trim()) {
      const flag = context.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
      const spPath = join(contextDir, resolveArtifactFileName(context.name, "-sysprompt.md"));
      writeFileSync(spPath, context.identity, { mode: 0o600 });
      parts.push(flag, shellQuote(spPath));
    }

    const activityFile = join(context.artifactDir, `activity-${context.id}.json`);
    const sentinelFile = join(context.artifactDir, `sentinel-${context.id}.done`);

    const envLines: string[] = [];
    if (context.isWorktree) {
      envLines.push("unset PI_CODING_AGENT_DIR");
      envLines.push("unset PI_CODING_AGENT_SESSION_DIR");
      envLines.push("export PI_REX_AGENT_WORKTREE=1");
    } else if (context.localAgentDir && existsSync(context.localAgentDir)) {
      envLines.push(`export PI_CODING_AGENT_DIR=${shellQuote(context.localAgentDir)}`);
    } else if (process.env.PI_CODING_AGENT_DIR) {
      envLines.push(`export PI_CODING_AGENT_DIR=${shellQuote(process.env.PI_CODING_AGENT_DIR)}`);
    }

    envLines.push("export PI_PROGRAM_STATUS=1");
    envLines.push(`export PI_DENY_TOOLS=${shellQuote([...context.denySet].join(","))}`);
    envLines.push(`export PI_REX_AGENT_ID=${shellQuote(context.id)}`);
    envLines.push(`export PI_REX_AGENT_NAME=${shellQuote(context.name)}`);
    if (context.agent) {
      envLines.push(`export PI_REX_AGENT_AGENT=${shellQuote(context.agent)}`);
    }
    envLines.push(`export PI_REX_AGENT_MODE=${shellQuote(context.mode)}`);
    if (context.effectiveAutoExit) {
      envLines.push("export PI_REX_AGENT_AUTO_EXIT=1");
    }
    envLines.push(`export PI_REX_AGENT_CLOSE_ON_DONE=${context.closeOnDone ? "1" : "0"}`);
    envLines.push(`export PI_REX_AGENT_DEPTH=${String(context.depth)}`);
    envLines.push(`export PI_REX_AGENT_SESSION=${shellQuote(sessionFile)}`);
    envLines.push(`export PI_REX_AGENT_ACTIVITY_FILE=${shellQuote(activityFile)}`);
    if (context.acceptCommand) {
      envLines.push(`export PI_REX_AGENT_ACCEPT_CMD=${shellQuote(context.acceptCommand)}`);
    }
    if (context.persistent) {
      envLines.push("export PI_REX_AGENT_PERSISTENT=1");
      if (context.notify) envLines.push("export PI_REX_AGENT_NOTIFY=1");
      if (context.inboxFile) envLines.push(`export PI_REX_AGENT_INBOX_FILE=${shellQuote(context.inboxFile)}`);
      if (context.outboxFile) envLines.push(`export PI_REX_AGENT_OUTBOX_FILE=${shellQuote(context.outboxFile)}`);
      if (context.noticesFile) envLines.push(`export PI_REX_AGENT_NOTICES_FILE=${shellQuote(context.noticesFile)}`);
      if (context.initialTaskId) envLines.push(`export PI_REX_AGENT_INITIAL_TASK_ID=${shellQuote(context.initialTaskId)}`);
    }

    if (!context.isWorktree && context.sessionMode === "fork" && context.taskDelivery === "direct") {
      appendSessionUserMessages(sessionFile, [worktreeUserText(context), forkHint]);
      envLines.push("export PI_REX_AGENT_SEEDED_PROMPT=1");
    } else if (!context.isWorktree) {
      const fullTask =
        context.taskDelivery === "direct"
          ? context.task
          : [context.roleBlock, context.modeHint, context.task, context.summaryInstruction]
              .filter((part) => Boolean(part && part.trim()))
              .join("\n\n");
      let taskArg: string;
      if (context.taskDelivery === "direct") {
        taskArg = fullTask;
      } else {
        const taskPath = join(contextDir, resolveArtifactFileName(context.name, ".md"));
        writeFileSync(taskPath, fullTask, { mode: 0o600 });
        taskArg = `@${taskPath}`;
      }
      const promptArgs = buildPiPromptArgs({
        effectiveSkills: context.skillsOverride ?? context.agentDefs?.skills,
        taskDelivery: context.taskDelivery,
        taskArg,
      });
      for (const arg of promptArgs) {
        parts.push(shellQuote(arg));
      }
    }

    const command = [
      `cd ${shellQuote(worktreeCwd ?? context.effectiveCwd)}`,
      parts.join(" "),
      `__rex_exit=$?`,
      `echo "__REX_AGENT_DONE_\${__rex_exit}__"`,
      `printf '%s\\n' "$__rex_exit" > ${shellQuote(sentinelFile)}`,
    ].join("\n");

    return {
      command,
      cli: this.id,
      sentinelFile,
      activityFile,
      scriptPreamble: envLines.join("\n"),
      ...(worktreeSession ? { sessionFile: worktreeSession.file } : {}),
      piToolPolicy: {
        tools: allowlist,
        denyTools: [...context.denySet],
        spawningDenied: context.spawningDenied,
        worktree: context.isWorktree,
        ...(context.agent ? { agent: context.agent } : {}),
      },
    };
  }

  async extractResult(context: SubagentResultContext): Promise<HarnessResult | null> {
    if (context.completionResult.summary) {
      return { summary: context.completionResult.summary };
    }
    const last = findLastAssistantMessage(context.sessionFile);
    if (last) return { summary: last };
    const failed = context.completionResult.reason === "error" || context.completionResult.exitCode !== 0;
    if (!failed) return null;
    try {
      const raw = await context.readScreen(120);
      const cleaned = raw.replace(/__REX_AGENT_DONE_\d+__/g, "").trim();
      if (cleaned) return { summary: cleaned };
    } catch {
      // ignore read error
    }
    return null;
  }
}
