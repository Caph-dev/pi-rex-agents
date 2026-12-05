import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acceptHintText, type AcceptSpec } from "./accept.ts";
import { loadAgentDefinition, resolveDenyTools, resolveEffectiveSessionMode } from "./catalog.ts";
import { resolveAgentConfigDir, type ThinkingLevel } from "./config.ts";
import { slugifyName } from "./host-text.ts";
import { createLifecycle } from "./lifecycle.ts";
import { resolveAgentMode, type AgentMode } from "./mode.ts";
import { monitorRun } from "./monitor.ts";
import { buildPiCommand, type PiCommandOptions } from "./pi-command.ts";
import { resolveModelPlan, type CatalogModelEntry } from "./routing.ts";
import { getCurrentDepth, type RunnerDependencies, type RunningSubagent, type SubagentLaunchInput } from "./runtime.ts";
import {
  allocateChildSessionFile, getArtifactDir, readLaunchPolicy, seedChildSessionFile, writeLaunchPolicy,
} from "./session.ts";
import { createManagedWorktree, upsertWorktreeRecord, type ManagedWorktreeRecord } from "./worktree.ts";

function taskPrompt(task: string, mode: AgentMode, accept?: AcceptSpec): string {
  const lifetime = mode === "task"
    ? "Work autonomously. Your session finalizes automatically when your response settles."
    : "Collaborate with the user as needed. Finish with /rex-done or rex_agent_done({ summary }) to return the result.";
  return [
    lifetime,
    "If blocked on parent input, call rex_agent_ping({ message }).",
    task,
    "Summarize your findings, modified files, and verification results.",
    ...(accept?.run ? [acceptHintText(accept.run)] : []),
  ].join("\n\n");
}

function availableModels(ctx: ExtensionContext): CatalogModelEntry[] | undefined {
  try {
    return ctx.modelRegistry?.getAvailable?.().map(({ provider, id, reasoning }) => ({
      provider, id, reasoning, fullId: `${provider}/${id}`,
    }));
  } catch {
    return undefined;
  }
}

export async function launchSubagent(deps: RunnerDependencies, ctx: ExtensionContext, pi: ExtensionAPI, input: SubagentLaunchInput) {
  deps.refreshConfig?.();
  const depth = getCurrentDepth();
  const agentDir = deps.agentDir ?? resolveAgentConfigDir();
  const resumeSession = input.resumeSession?.trim();
  const name = input.name?.trim() || (resumeSession ? "Resume" : "rex-agent");
  const id = randomUUID().slice(0, 8);
  const closeOnDone = deps.config.behavior.closeOnDone;
  const accept = input.accept ?? undefined;
  const parentSessionFile = ctx.sessionManager.getSessionFile();
  const parentSessionDir = parentSessionFile ? dirname(parentSessionFile) : undefined;
  const parentSessionId = ctx.sessionManager.getSessionId();
  let worktree: ManagedWorktreeRecord | undefined;
  let command: PiCommandOptions;
  let plan: RunningSubagent["plan"];

  const common = { id, name, childEntryPath: deps.childEntryPath, closeOnDone, depth: depth + 1, acceptCommand: accept?.run };
  if (resumeSession) {
    const sessionFile = resolve(ctx.cwd, resumeSession);
    if (!statSync(sessionFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Session file does not exist: ${sessionFile}`);
    }
    const policy = readLaunchPolicy(sessionFile);
    if (policy.worktree) {
      throw new Error(`Cannot resume managed worktree session ${sessionFile}. Continue inside its retained Rex worktree session.`);
    }
    const cwd = resolve(ctx.cwd, input.cwd?.trim() || ".");
    command = {
      ...common, kind: "resume", cwd, sessionFile, policy, message: input.task,
      mode: resolveAgentMode(input), localAgentDir: join(cwd, ".pi", "agent"),
      artifactDir: getArtifactDir({ parentSessionDir: parentSessionDir ?? dirname(sessionFile), parentSessionId }),
    };
  } else {
    if (depth >= deps.config.spawning.maxDepth) {
      throw new Error(`Maximum subagent nesting depth (${deps.config.spawning.maxDepth}) reached at depth ${depth}.`);
    }
    const task = input.task?.trim();
    if (!task) throw new Error("task is required for a new Rex subagent.");
    const roleName = input.agent?.trim();
    const role = roleName ? loadAgentDefinition(roleName, { cwd: ctx.cwd, agentDir }) : null;
    if (roleName && !role) throw new Error(`Role "${roleName}" not found. Run /rex-agent list to see available roles.`);
    const branch = input.worktree?.branch?.trim();
    if (input.worktree && !branch) throw new Error("worktree.branch is required for a managed worktree launch.");

    const mode = resolveAgentMode({ mode: input.mode ?? role?.mode });
    const sessionMode = resolveEffectiveSessionMode({ explicitFork: input.fork, agentDefs: role });
    plan = resolveModelPlan({
      explicitModel: input.model, explicitThinking: input.thinking,
      agentName: role?.name, agentModel: role?.model, agentThinking: role?.thinking,
      configModels: deps.config.models,
      parentModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
      parentThinking: pi.getThinkingLevel() as ThinkingLevel,
      authenticatedModels: availableModels(ctx),
    });

    let cwd = resolve(ctx.cwd, (input.cwd ?? role?.cwd)?.trim() || ".");
    const artifactDir = getArtifactDir({ parentSessionDir, parentSessionId });
    if (branch) {
      worktree = await createManagedWorktree({
        id, name, sourceCwd: cwd, branch, base: input.worktree?.base, parentSessionId, agentDir, artifactDir,
      });
      cwd = worktree.path;
    }
    const localAgentDir = join(cwd, ".pi", "agent");
    const sessionFile = allocateChildSessionFile({
      parentSessionDir: existsSync(localAgentDir) ? join(localAgentDir, "sessions") : parentSessionDir, id,
    });
    seedChildSessionFile({ childSessionFile: sessionFile, sessionMode, parentSessionFile, cwd });
    command = {
      ...common, kind: "launch", cwd, sessionFile, artifactDir, localAgentDir, mode,
      prompt: taskPrompt(task, mode, accept), model: plan.model, thinking: plan.thinking,
      fork: sessionMode === "fork", identity: role?.body, systemPromptMode: role?.systemPromptMode,
      skills: role?.skills, tools: role?.tools, denyTools: resolveDenyTools(role),
      spawningDenied: role?.spawning === false, worktree: Boolean(worktree),
      agent: role?.name,
    };
  }

  const { cwd, sessionFile, mode, artifactDir } = command;
  const built = buildPiCommand(command);
  if (command.kind === "launch") writeLaunchPolicy(sessionFile, built.piToolPolicy);
  const launched = await deps.surface.launchSurface({
    name, cwd, scriptPath: join(artifactDir, `${command.kind}-${id}.sh`),
    scriptPreamble: built.scriptPreamble, command: built.command,
    worktreeSession: Boolean(worktree),
    sessionLabel: worktree ? `${slugifyName(name, "wt")}-${slugifyName(worktree.branch, "br")}` : undefined,
  }, deps.config.panes);
  if (worktree) {
    worktree = { ...worktree, rexSessionId: launched.sessionId, rexBlockId: launched.blockId };
    upsertWorktreeRecord(worktree, agentDir);
  }

  const running: RunningSubagent = {
    id, name, cwd, sessionFile, mode, closeOnDone, accept, worktree, plan,
    agent: built.piToolPolicy.agent, rexSessionId: launched.sessionId, blockId: launched.blockId,
    sentinelFile: built.sentinelFile, activityFile: built.activityFile,
    lifecycle: createLifecycle(), abortController: new AbortController(),
  };
  deps.runtime.runningSubagents.set(id, running);
  deps.runtime.onWidgetChange?.();
  void monitorRun(deps, running, agentDir);
  return {
    id, name, status: "started" as const, model: plan?.model, thinking: plan?.thinking,
    rexSessionId: launched.sessionId, blockId: launched.blockId, sessionFile,
    ...(worktree ? { worktreePath: worktree.path, worktreeBranch: worktree.branch } : {}),
  };
}
