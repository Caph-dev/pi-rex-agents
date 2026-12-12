import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RexCliError } from "../rex/client.ts";
import { acceptHintText, validateAcceptSpec, type AcceptSpec } from "./accept.ts";
import { loadAgentDefinition, resolveDenyTools, resolveEffectiveSessionMode } from "./catalog.ts";
import { confirmBlockEnded } from "./completion.ts";
import { resolveAgentConfigDir, type ThinkingLevel } from "./config.ts";
import { slugifyName } from "./host-text.ts";
import { createLifecycle } from "./lifecycle.ts";
import { resolveAgentMode, type AgentMode } from "./mode.ts";
import { monitorRun } from "./monitor.ts";
import { buildPiCommand, type PiCommandOptions } from "./pi-command.ts";
import { collectAvailableModels, resolveModelPlan } from "./routing.ts";
import { getCurrentDepth, type RunnerDependencies, type RunningSubagent, type SubagentLaunchInput } from "./runtime.ts";
import {
  acquireSessionLock, allocateChildSessionFile, getArtifactDir, hasValidSessionHeader,
  readLaunchPolicy, readSessionHeaderCwd, releaseSessionLock, seedChildSessionFile,
  updateSessionLock, writeLaunchPolicy,
} from "./session.ts";
import {
  canonicalPath,
  createManagedWorktree,
  upsertWorktreeRecord,
  type ManagedWorktreeRecord,
} from "./worktree.ts";

function resolveExistingWorkingDir(dir: string): string {
  const abs = resolve(dir);
  let real: string;
  try {
    real = typeof realpathSync.native === "function" ? realpathSync.native(abs) : realpathSync(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`Working directory does not exist or is not a directory: ${abs}`, { cause: error });
    }
    throw error;
  }
  if (!statSync(real, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${abs}`);
  }
  return real;
}

async function retainWorktreeOnError(
  worktree: ManagedWorktreeRecord | undefined,
  agentDir: string,
  error: unknown,
  options?: { launched?: { sessionId: string; blockId: string }; partialSessionId?: string },
): Promise<never> {
  if (!worktree) throw error;
  const launched = options?.launched;
  const partialSessionId = !launched ? options?.partialSessionId : undefined;
  let retainedSaved = false;
  let registryError: string | undefined;
  try {
    await upsertWorktreeRecord(
      {
        ...worktree,
        ...(launched ? { rexSessionId: launched.sessionId, rexBlockId: launched.blockId } : {}),
        ...(partialSessionId ? { rexSessionId: partialSessionId } : {}),
        status: "retained",
      },
      agentDir,
    );
    retainedSaved = true;
  } catch (err) {
    registryError = err instanceof Error ? err.message : String(err);
  }
  const message = error instanceof Error ? error.message : String(error);
  const statusLine = retainedSaved
    ? `Worktree "${worktree.branch}" (id=${worktree.id}) was created at ${worktree.path} and marked retained.\nRemove it with: /rex-worktree remove ${worktree.id}`
    : `Worktree "${worktree.branch}" (id=${worktree.id}) was created at ${worktree.path}, but updating the registry failed (${registryError}).`;
  const rexLine = launched
    ? `\nRex session=${launched.sessionId} block=${launched.blockId}`
    : partialSessionId
      ? `\nRex session=${partialSessionId}`
      : "";
  throw new Error(`${message}\n${statusLine}${rexLine}`, { cause: error });
}

function taskPrompt(task: string, mode: AgentMode, accept?: AcceptSpec, worktree = false): string {
  const lifetime = mode === "task"
    ? "Work autonomously. Your session finalizes automatically when your response settles."
    : "Collaborate with the user as needed. Finish with /rex-done or rex_agent_done({ summary }) to return the result.";
  const blocker = worktree
    ? "If blocked on parent or user input, call rex_agent_ping({ message }) to notify the parent and pause auto-completion until resolved in this worktree pane."
    : "If blocked on parent input, call rex_agent_ping({ message }).";
  return [
    lifetime,
    blocker,
    task,
    "Summarize your findings, modified files, and verification results.",
    ...(accept?.run ? [acceptHintText(accept.run)] : []),
  ].join("\n\n");
}

function resumePrompt(task: string | undefined, accept?: AcceptSpec): string | undefined {
  const trimmed = task?.trim();
  if (!trimmed) return undefined;
  return accept?.run ? `${trimmed}\n\n${acceptHintText(accept.run)}` : trimmed;
}

export async function launchSubagent(
  deps: RunnerDependencies,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  input: SubagentLaunchInput,
  signal?: AbortSignal,
) {
  deps.refreshConfig?.();
  const depth = getCurrentDepth();
  const agentDir = deps.agentDir ?? resolveAgentConfigDir();
  const caller = input.caller ?? "model";
  const id = randomUUID().slice(0, 8);
  const closeOnDone = deps.config.behavior.closeOnDone;
  const accept = validateAcceptSpec(input.accept);
  const parentSessionFile = ctx.sessionManager.getSessionFile();
  const parentSessionDir = parentSessionFile ? dirname(parentSessionFile) : undefined;
  const parentSessionId = ctx.sessionManager.getSessionId();
  const launchEpoch = deps.runtime.sessionEpoch;

  const assertStillOwned = () => {
    if (signal?.aborted) {
      throw new Error("Subagent launch aborted.");
    }
    if (
      deps.runtime.sessionEpoch !== launchEpoch ||
      (parentSessionId && deps.runtime.liveSessionId && deps.runtime.liveSessionId !== parentSessionId)
    ) {
      throw new Error("Subagent launch aborted because the parent session changed.");
    }
  };

  if (input.resumeSession !== undefined && !input.resumeSession.trim()) {
    throw new Error("resumeSession must be a non-empty .jsonl session file path.");
  }
  const resumeSession = input.resumeSession?.trim();

  let worktree: ManagedWorktreeRecord | undefined;
  let command: PiCommandOptions;
  let plan: RunningSubagent["plan"];
  let name: string;
  let lockedSessionFile: string | undefined;
  let sessionLockToken: string | undefined;
  let reservedCanonicalSession: string | undefined;
  let handoffComplete = false;
  let preserveSessionLock = false;

  const common = {
    id,
    parentCwd: ctx.cwd,
    childEntryPath: deps.childEntryPath,
    closeOnDone,
    depth: depth + 1,
    acceptCommand: accept?.run,
    acceptTimeoutMs: accept?.timeoutMs,
  };

  try {
    if (resumeSession) {
      const disallowed: string[] = [];
      if (input.agent !== undefined) disallowed.push("agent");
      if (input.model !== undefined) disallowed.push("model");
      if (input.thinking !== undefined) disallowed.push("thinking");
      if (input.fork !== undefined) disallowed.push("fork");
      if (input.worktree !== undefined) disallowed.push("worktree");
      if (disallowed.length > 0) {
        throw new Error(`resumeSession cannot be combined with launch-only fields: ${disallowed.join(", ")}.`);
      }

      const rawSessionFile = resolve(ctx.cwd, resumeSession);
      if (!statSync(rawSessionFile, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Session file does not exist: ${rawSessionFile}`);
      }

      // Synchronously claim in-process session ownership before any await to block concurrent resume races.
      const sessionFile = canonicalPath(rawSessionFile);
      const activeConflict = [...deps.runtime.runningSubagents.values()].find(
        (run) => !run.lifecycle.terminalOutcome && canonicalPath(run.sessionFile) === sessionFile,
      );
      if (activeConflict || deps.runtime.pendingSessionPaths.has(sessionFile)) {
        const detail = activeConflict
          ? `subagent "${activeConflict.name}" (${activeConflict.id}) is already running on this session.`
          : "another launch or resume is already in progress for this session.";
        throw new Error(`Cannot resume ${sessionFile}: ${detail}`);
      }
      deps.runtime.pendingSessionPaths.add(sessionFile);
      reservedCanonicalSession = sessionFile;

      const policy = readLaunchPolicy(sessionFile);
      if (policy.worktree) {
        throw new Error(`Cannot resume managed worktree session ${sessionFile}. Continue inside its retained Rex worktree session.`);
      }

      // Determine authoritative cwd from session header (matching Pi's SessionManager.open()) and policy.
      const headerCwd = readSessionHeaderCwd(sessionFile);
      if (headerCwd && policy.cwd && canonicalPath(headerCwd) !== canonicalPath(policy.cwd)) {
        throw new Error(
          `Cannot resume ${sessionFile}: session header cwd (${headerCwd}) does not match launch policy cwd (${policy.cwd}).`,
        );
      }
      const sessionCwdRaw = headerCwd ?? policy.cwd;
      if (!sessionCwdRaw) {
        throw new Error(`Cannot resume ${sessionFile}: unable to determine original session working directory.`);
      }
      if (input.cwd?.trim() && canonicalPath(resolve(ctx.cwd, input.cwd.trim())) !== canonicalPath(sessionCwdRaw)) {
        throw new Error(
          `resumeSession cannot change cwd (session belongs to ${sessionCwdRaw}). Omit cwd to resume in the original directory.`,
        );
      }
      const sessionCwd = resolveExistingWorkingDir(sessionCwdRaw);

      if (caller !== "user") {
        const policyDisables = policy.disableModelInvocation === true;
        const roleDisables = policy.agent
          ? loadAgentDefinition(policy.agent, { cwd: sessionCwd, agentDir })?.disableModelInvocation === true
          : false;
        if (policyDisables || roleDisables) {
          throw new Error(
            `Role "${policy.agent ?? "hidden"}" disables model invocation and cannot be resumed by the model.`,
          );
        }
      }

      const mode = resolveAgentMode({ mode: input.mode ?? policy.mode });
      const message = resumePrompt(input.task, accept);
      if (!message && mode !== "interactive") {
        throw new Error('resumeSession requires a follow-up task unless mode is "interactive".');
      }

      const lock = await acquireSessionLock({
        sessionFile,
        runId: id,
        inspectBlock: deps.surface.inspectBlock
          ? (sid, bid) => deps.surface.inspectBlock(sid, bid, signal)
          : undefined,
      });
      lockedSessionFile = sessionFile;
      sessionLockToken = lock.token;
      assertStillOwned();

      name = input.name?.trim() || policy.agent || "Resume";
      const initialSessionBytes = statSync(sessionFile, { throwIfNoEntry: false })?.size ?? 0;
      command = {
        ...common, name, kind: "resume", cwd: sessionCwd, sessionFile, initialSessionBytes, policy, message,
        mode, localAgentDir: join(sessionCwd, ".pi", "agent"),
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
      if (roleName && !role) throw new Error(`Role "${roleName}" not found. Run /rex-agents to see available roles.`);
      if (caller !== "user" && role?.disableModelInvocation) {
        throw new Error(
          `Role "${role.name}" disables model invocation (disable-model-invocation: true). Invoke it manually with /rex-agent ${role.name} <task>.`,
        );
      }
      const branch = input.worktree?.branch?.trim();
      if (input.worktree && !branch) throw new Error("worktree.branch is required for a managed worktree launch.");

      name = input.name?.trim() || role?.name || "rex-agent";
      const mode = resolveAgentMode({ mode: input.mode ?? role?.mode });
      const sessionMode = resolveEffectiveSessionMode({ explicitFork: input.fork, agentDefs: role });
      if (sessionMode === "fork" && !hasValidSessionHeader(parentSessionFile)) {
        throw new Error(
          `Cannot fork subagent "${name}": parent session transcript is missing or empty. Omit fork or set fork=false to run standalone.`,
        );
      }

      plan = resolveModelPlan({
        explicitModel: input.model, explicitThinking: input.thinking,
        agentName: role?.name, agentModel: role?.model, agentThinking: role?.thinking,
        configModels: deps.config.models,
        parentModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        parentThinking: pi.getThinkingLevel() as ThinkingLevel,
        authenticatedModels: collectAvailableModels(ctx) ?? undefined,
      });

      let cwd = resolveExistingWorkingDir(resolve(ctx.cwd, (input.cwd ?? role?.cwd)?.trim() || "."));
      const artifactDir = getArtifactDir({ parentSessionDir, parentSessionId });
      if (branch) {
        assertStillOwned();
        await deps.surface.preflight(true, signal);
        assertStillOwned();
        worktree = await createManagedWorktree({
          id, name, sourceCwd: cwd, branch, base: input.worktree?.base, parentSessionId, agentDir,
        });
        cwd = resolveExistingWorkingDir(worktree.path);
      }

      try {
        assertStillOwned();
        const localAgentDir = join(cwd, ".pi", "agent");
        const sessionFile = allocateChildSessionFile({
          parentSessionDir: existsSync(localAgentDir) ? join(localAgentDir, "sessions") : parentSessionDir, id,
        });
        const canonicalSession = canonicalPath(sessionFile);
        deps.runtime.pendingSessionPaths.add(canonicalSession);
        reservedCanonicalSession = canonicalSession;

        const lock = await acquireSessionLock({ sessionFile, runId: id });
        lockedSessionFile = sessionFile;
        sessionLockToken = lock.token;

        seedChildSessionFile({ childSessionFile: sessionFile, sessionMode, parentSessionFile, cwd });
        const initialSessionBytes = statSync(sessionFile, { throwIfNoEntry: false })?.size ?? 0;
        command = {
          ...common, name, kind: "launch", cwd, sessionFile, initialSessionBytes, artifactDir, localAgentDir, mode,
          prompt: taskPrompt(task, mode, accept, Boolean(worktree)), model: plan.model, thinking: plan.thinking,
          fork: sessionMode === "fork", identity: role?.body, systemPromptMode: role?.systemPromptMode,
          skills: role?.skills, tools: role?.tools, denyTools: resolveDenyTools(role),
          worktree: Boolean(worktree), agent: role?.name,
          disableModelInvocation: role?.disableModelInvocation,
        };
      } catch (error) {
        await retainWorktreeOnError(worktree, agentDir, error);
      }
    }

    const { cwd, sessionFile, mode, artifactDir, initialSessionBytes } = command!;
    let built: ReturnType<typeof buildPiCommand>;
    try {
      assertStillOwned();
      built = buildPiCommand(command!);
      if (command!.kind === "launch") writeLaunchPolicy(sessionFile, built.piToolPolicy);
    } catch (error) {
      await retainWorktreeOnError(worktree, agentDir, error);
    }

    let launched: Awaited<ReturnType<typeof deps.surface.launchSurface>>;
    try {
      launched = await deps.surface.launchSurface({
        name, cwd, scriptPath: join(artifactDir, `${command!.kind}-${id}.sh`),
        scriptPreamble: built!.scriptPreamble, command: built!.command,
        worktreeSession: Boolean(worktree),
        sessionLabel: worktree ? `${slugifyName(name, "wt")}-${slugifyName(worktree.branch, "br")}` : undefined,
        signal,
      }, deps.config.panes);
    } catch (error) {
      const rexCause = error instanceof RexCliError
        ? error
        : error instanceof Error && error.cause instanceof RexCliError
          ? error.cause
          : undefined;
      await retainWorktreeOnError(worktree, agentDir, error, {
        partialSessionId: rexCause?.partialSessionId,
      });
    }

    // Unified compensation for post-launch steps until monitorRun takes ownership.
    try {
      if (lockedSessionFile && sessionLockToken) {
        updateSessionLock(lockedSessionFile, sessionLockToken, {
          rexSessionId: launched!.sessionId,
          rexBlockId: launched!.blockId,
        });
      }

      assertStillOwned();

      if (worktree) {
        worktree = {
          ...worktree,
          rexSessionId: launched!.sessionId,
          rexBlockId: launched!.blockId,
        };
        await upsertWorktreeRecord(worktree, agentDir);
        assertStillOwned();
      }

      const running: RunningSubagent = {
        id, name, cwd, sessionFile, mode, closeOnDone, accept, worktree, plan,
        parentSessionId,
        sessionLockToken,
        agent: built!.piToolPolicy.agent,
        rexSessionId: launched!.sessionId,
        blockId: launched!.blockId,
        exitSidecarFile: built!.exitSidecarFile,
        sentinelFile: built!.sentinelFile,
        activityFile: built!.activityFile,
        initialSessionBytes,
        lifecycle: createLifecycle(),
        abortController: new AbortController(),
      };
      deps.runtime.runningSubagents.set(id, running);
      running.monitorPromise = monitorRun(deps, running, agentDir);
      handoffComplete = true;
      deps.runtime.onWidgetChange?.();
      return {
        id,
        name,
        status: "started" as const,
        agent: built!.piToolPolicy.agent,
        mode,
        model: plan?.model,
        thinking: plan?.thinking,
        rexSessionId: launched!.sessionId,
        blockId: launched!.blockId,
        sessionFile,
        ...(accept ? { acceptCommand: accept.run } : {}),
        ...(worktree ? { worktreePath: worktree.path, worktreeBranch: worktree.branch } : {}),
      };
    } catch (error) {
      if (handoffComplete) throw error;
      let closeOk = false;
      if (deps.surface.closeBlock) {
        try {
          await deps.surface.closeBlock(launched!.sessionId, launched!.blockId);
          closeOk = true;
        } catch {
          closeOk = false;
        }
      }

      const blockEnded = await confirmBlockEnded({
        sentinelFile: built!.sentinelFile,
        rexSessionId: launched!.sessionId,
        blockId: launched!.blockId,
        inspectBlock: deps.surface.inspectBlock
          ? (sid, bid) => deps.surface.inspectBlock(sid, bid)
          : undefined,
        waitMs: 500,
        closeSucceededWithoutInspector: closeOk,
      });

      if (worktree && deps.surface.inspectSessionBlocks && deps.surface.killSession) {
        const sessInsp = await deps.surface.inspectSessionBlocks(launched!.sessionId).catch(() => null);
        const allEnded =
          sessInsp?.ok === true &&
          sessInsp.blocks.every(
            (entry) =>
              entry.inspection.kind === "missing" ||
              (entry.inspection.kind === "present" && entry.inspection.ended),
          );
        if (allEnded) {
          await deps.surface.killSession(launched!.sessionId).catch(() => {});
        }
      }

      if (!blockEnded && lockedSessionFile && sessionLockToken) {
        preserveSessionLock = true;
        try {
          updateSessionLock(lockedSessionFile, sessionLockToken, {
            pid: 0,
            rexSessionId: launched!.sessionId,
            rexBlockId: launched!.blockId,
          });
        } catch {
          // Leave existing lock intact rather than releasing while block may still be alive.
        }
      }

      if (worktree) {
        await retainWorktreeOnError(worktree, agentDir, error, { launched: launched! });
      }
      throw error;
    }
  } finally {
    if (reservedCanonicalSession) {
      deps.runtime.pendingSessionPaths.delete(reservedCanonicalSession);
    }
    if (!handoffComplete && !preserveSessionLock && lockedSessionFile && sessionLockToken) {
      releaseSessionLock(lockedSessionFile, sessionLockToken);
    }
  }
}
