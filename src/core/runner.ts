import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RexEventWatcher, type BlockInspection } from "../rex/inspect.ts";
import type { RexSurfaceProvider } from "../rex/surface.ts";
import { acceptHintText, formatAcceptLine, verifyAcceptInParent, type AcceptResult, type AcceptSpec } from "./accept.ts";
import {
  loadAgentDefinition,
  resolveDenyTools,
  resolveEffectiveSessionMode,
  type AgentDefinition,
} from "./catalog.ts";
import { resolvePaneKeepOpen, waitForCompletion } from "./completion.ts";
import {
  resolveAgentConfigDir,
  type RexAgentsConfig,
  type ThinkingLevel,
} from "./config.ts";
import { encodeHostValue, sanitizeReportBody, slugifyName } from "./host-text.ts";
import {
  INITIAL_IDLE_REMINDER,
  interactiveIdleReminder,
  modeBehavior,
  resolveAgentMode,
  stepIdleReminder,
  type AgentMode,
  type IdleReminderState,
} from "./mode.ts";
import {
  createLifecycle,
  markCancelRequested,
  markCancelUnconfirmed,
  markCompletionDetected,
  markDelivery,
  markInterruptRequested,
  markTerminalOutcome,
  observeActivity,
  observeBlockInspection,
  projectLifecycle,
  type SubagentLifecycle,
} from "./lifecycle.ts";
import { buildPiCommand } from "./pi-command.ts";
import {
  appendOutcomeLedger,
  resolveRuntimePlans,
  type CatalogModelEntry,
  type RuntimeAttemptPlan,
} from "./routing.ts";
import {
  allocateChildSessionFile,
  findLastAssistantMessage,
  getArtifactDir,
  readLaunchPolicy,
  seedChildSessionFile,
  writeLaunchPolicy,
} from "./session.ts";
import {
  createManagedWorktree,
  inspectWorktree,
  upsertWorktreeRecord,
  type ManagedWorktreeRecord,
  type WorktreeSpec,
} from "./worktree.ts";

export const REX_RESULT_MESSAGE_TYPE = "rex_agent_result";
export const REX_STATUS_MESSAGE_TYPE = "rex_agent_status";
const RUNTIME_SYMBOL = Symbol.for("pi-rex-agents:runtime");

export interface SubagentResultDetails {
  id: string;
  name: string;
  agent?: string;
  model: string;
  thinking: ThinkingLevel;
  outcome: "completed" | "failed" | "cancelled" | "help-request";
  durationMs: number;
  sessionFile: string;
  sessionId: string;
  blockId: string;
  keepOpen: boolean;
  summary: string;
  errorMessage?: string;
  pingMessage?: string;
  acceptResult: AcceptResult;
  worktree?: {
    path: string;
    branch: string;
    baseSha: string;
    headSha?: string;
    commitsAhead?: number;
    cleanState: string;
    rexSessionId?: string;
  };
  cancellation?: {
    requestedAt: number;
    confirmedAt?: number;
    termination: "confirmed" | "unconfirmed";
  };
}

export interface RunningSubagent {
  id: string;
  name: string;
  agent?: string;
  rexSessionId: string;
  blockId: string;
  cwd: string;
  sessionFile: string;
  sentinelFile: string;
  activityFile?: string;
  mode: AgentMode;
  interactive: boolean;
  closeOnDone: boolean;
  idleReminder: IdleReminderState;
  accept?: AcceptSpec;
  worktree?: ManagedWorktreeRecord;
  plan: RuntimeAttemptPlan;
  lifecycle: SubagentLifecycle;
  abortController: AbortController;
}

export interface HeldDelivery {
  customType: string;
  content: string;
  details: unknown;
}

export interface SubagentRuntimeState {
  runningSubagents: Map<string, RunningSubagent>;
  heldDeliveries: HeldDelivery[];
  liveApi?: ExtensionAPI;
  liveCtx?: ExtensionContext;
  config?: RexAgentsConfig;
  eventWatchers: Map<string, RexEventWatcher>;
  onWidgetChange?: () => void;
  sessionSwitching?: boolean;
}

export interface SubagentLaunchInput {
  name: string;
  task: string;
  agent?: string;
  systemPrompt?: string;
  model?: string;
  thinking?: ThinkingLevel;
  skills?: string;
  tools?: string;
  cwd?: string;
  fork?: boolean;
  mode?: string;
  worktree?: WorktreeSpec | null;
  accept?: AcceptSpec | null;
  closeOnDone?: boolean;
}

export function getOrCreateRuntimeState(): SubagentRuntimeState {
  const g = globalThis as Record<symbol, SubagentRuntimeState | undefined>;
  let state = g[RUNTIME_SYMBOL];
  if (!state) {
    state = {
      runningSubagents: new Map<string, RunningSubagent>(),
      heldDeliveries: [],
      eventWatchers: new Map<string, RexEventWatcher>(),
    };
    g[RUNTIME_SYMBOL] = state;
  }
  return state;
}

export function getCurrentDepth(): number {
  const raw = process.env.PI_REX_AGENT_DEPTH ?? "0";
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function hasActiveChildren(runtime = getOrCreateRuntimeState()): boolean {
  for (const child of runtime.runningSubagents.values()) {
    const proj = projectLifecycle(child.lifecycle);
    if (!proj.isTerminal) return true;
  }
  return false;
}

export function shouldPreserveOnShutdown(reason: string | undefined): boolean {
  return reason === "reload" || reason === "new" || reason === "resume" || reason === "fork";
}

export function cleanupRuntimeOnShutdown(
  reason: string | undefined,
  runtime = getOrCreateRuntimeState(),
): void {
  if (shouldPreserveOnShutdown(reason)) {
    runtime.sessionSwitching = true;
    return;
  }
  for (const watcher of runtime.eventWatchers.values()) {
    watcher.dispose();
  }
  runtime.eventWatchers.clear();

  for (const child of runtime.runningSubagents.values()) {
    child.lifecycle = markDelivery(child.lifecycle, "suppressed");
    child.abortController.abort();
  }
  runtime.runningSubagents.clear();
  runtime.heldDeliveries.length = 0;
}

export function flushHeldDeliveries(runtime = getOrCreateRuntimeState()): void {
  runtime.sessionSwitching = false;
  const api = runtime.liveApi;
  if (!api || runtime.heldDeliveries.length === 0) return;

  const pending = runtime.heldDeliveries.splice(0, runtime.heldDeliveries.length);
  for (const item of pending) {
    deliverCustomMessage(runtime, item.customType, item.content, item.details);
  }
}

export function deliverCustomMessage(
  runtime: SubagentRuntimeState,
  customType: string,
  content: string,
  details: unknown,
): void {
  const api = runtime.liveApi;
  const ctx = runtime.liveCtx;
  if (!api || runtime.sessionSwitching) {
    runtime.heldDeliveries.push({ customType, content, details });
    return;
  }
  const isIdle = ctx?.isIdle?.() ?? true;
  try {
    api.sendMessage(
      {
        customType,
        content,
        display: true,
        details,
      },
      isIdle ? { triggerTurn: true } : { triggerTurn: true, deliverAs: "steer" },
    );
  } catch {
    runtime.heldDeliveries.push({ customType, content, details });
  }
}

function getOrStartWatcher(
  runtime: SubagentRuntimeState,
  surface: RexSurfaceProvider,
  sessionId: string,
): RexEventWatcher | undefined {
  if (!runtime.config?.rex.useEventStream) return undefined;
  let watcher = runtime.eventWatchers.get(sessionId);
  if (!watcher) {
    watcher = new RexEventWatcher(surface.client, sessionId);
    runtime.eventWatchers.set(sessionId, watcher);
  }
  return watcher;
}

export function resolveRunTarget(
  runtime: SubagentRuntimeState,
  target: { id?: string; name?: string },
): { ok: true; run: RunningSubagent } | { ok: false; error: string } {
  const id = target.id?.trim();
  const name = target.name?.trim();
  if (!id && !name) {
    return { ok: false, error: "Specify either id or name to select a running subagent." };
  }
  if (id) {
    const exact = runtime.runningSubagents.get(id);
    if (!exact) return { ok: false, error: `No active subagent with id "${id}".` };
    return { ok: true, run: exact };
  }
  const matches = [...runtime.runningSubagents.values()].filter((r) => r.name === name);
  if (matches.length === 0) {
    return { ok: false, error: `No active subagent named "${name}".` };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Multiple active subagents are named "${name}" (${matches.map((m) => m.id).join(", ")}). Target by exact id instead.`,
    };
  }
  return { ok: true, run: matches[0] };
}

function resolveEffectiveCwd(requested: string | undefined, parentCwd: string): string {
  if (!requested || !requested.trim()) return parentCwd;
  return isAbsolute(requested) ? requested : resolve(parentCwd, requested);
}

function getAuthenticatedCatalog(ctx: ExtensionContext): CatalogModelEntry[] | undefined {
  try {
    const models = ctx.modelRegistry?.getAvailable?.();
    if (!Array.isArray(models) || models.length === 0) return undefined;
    return models.map((m) => ({
      provider: m.provider,
      id: m.id,
      fullId: `${m.provider}/${m.id}`,
      reasoning: m.reasoning,
      name: m.name,
    }));
  } catch {
    return undefined;
  }
}

function currentParentModelId(ctx: ExtensionContext): string | undefined {
  const m = ctx.model;
  if (!m) return undefined;
  return `${m.provider}/${m.id}`;
}

export interface RunnerDependencies {
  runtime: SubagentRuntimeState;
  config: RexAgentsConfig;
  surface: RexSurfaceProvider;
  childEntryPath: string;
  agentDir?: string;
  refreshConfig?: () => void;
}

function buildTaskPrompt(task: string, mode: AgentMode, accept?: AcceptSpec): string {
  const modeHint = mode === "task"
    ? "Complete your task autonomously. Your session will finalize automatically when your response settles. " +
      "If you hit an unrecoverable blocker requiring parent guidance, call rex_agent_ping({ message })."
    : "Collaborate with the user if needed. Finish with /rex-done or rex_agent_done({ summary }). " +
      "The result returns to the parent. Call rex_agent_ping({ message }) if blocked on parent input.";
  const summaryInstruction = "Provide a clear, concise final response summarizing concrete findings, modified files, and verification results.";
  return [modeHint, task, summaryInstruction, ...(accept?.run ? [acceptHintText(accept.run)] : [])].join("\n\n");
}

function formatResultMessageContent(details: SubagentResultDetails): string {
  const header =
    details.outcome === "help-request"
      ? `Rex subagent "${encodeHostValue(details.name, 80)}" needs help.`
      : details.outcome === "cancelled"
        ? `Rex subagent "${encodeHostValue(details.name, 80)}" was cancelled.`
        : details.outcome === "failed"
          ? `Rex subagent "${encodeHostValue(details.name, 80)}" failed.`
          : `Rex subagent "${encodeHostValue(details.name, 80)}" completed.`;

  const meta: string[] = [
    `id=${details.id}`,
    `model=${details.model} (${details.thinking})`,
    `duration=${Math.round(details.durationMs / 1000)}s`,
    formatAcceptLine(details.acceptResult),
    `session=${encodeHostValue(details.sessionFile, 300)}`,
  ];
  if (details.keepOpen && !details.worktree) {
    meta.push(`paneOpen=true (session=${details.sessionId}, block=${details.blockId})`);
  }
  if (details.worktree) {
    meta.push(
      `worktree=${encodeHostValue(details.worktree.path, 300)} (branch=${encodeHostValue(details.worktree.branch, 120)}, state=${details.worktree.cleanState}, commitsAhead=${details.worktree.commitsAhead ?? "unknown"}, rexSession=${details.worktree.rexSessionId ?? "none"})`,
    );
  }

  const body =
    details.outcome === "help-request"
      ? details.pingMessage || "No help message provided."
      : details.outcome === "failed"
        ? `${details.errorMessage ?? "Unknown failure"}${details.summary ? `\n\nLast output:\n${details.summary}` : ""}`
        : details.summary || "(no output)";

  const kind =
    details.outcome === "help-request"
      ? "help-request"
      : details.outcome === "cancelled"
        ? "cancelled"
        : details.outcome === "failed"
          ? "error"
          : "result";

  return [
    header,
    meta.join(" | "),
    `<rex_agent_report from="${encodeHostValue(details.name, 80)}" kind="${kind}">`,
    sanitizeReportBody(body),
    "</rex_agent_report>",
  ].join("\n");
}

export async function launchSubagent(
  deps: RunnerDependencies,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  input: SubagentLaunchInput,
): Promise<{
  id: string;
  name: string;
  status: "started" | "uncertain";
  model: string;
  thinking: ThinkingLevel;
  rexSessionId?: string;
  blockId?: string;
  sessionFile: string;
  worktreePath?: string;
  worktreeBranch?: string;
  error?: string;
}> {
  deps.refreshConfig?.();
  const depth = getCurrentDepth();
  if (depth >= deps.config.spawning.maxDepth) {
    throw new Error(
      `Maximum subagent nesting depth (${deps.config.spawning.maxDepth}) reached at depth ${depth}.`,
    );
  }

  const name = input.name.trim() || "rex-agent";
  const parentCwd = ctx.cwd;
  const agentDir = deps.agentDir ?? resolveAgentConfigDir();
  let agentDefs: AgentDefinition | null = null;
  if (input.agent && input.agent.trim()) {
    agentDefs = loadAgentDefinition(input.agent.trim(), { cwd: parentCwd, agentDir });
    if (!agentDefs) {
      throw new Error(`Agent role "${input.agent.trim()}" not found in .pi/agents, global agents, or bundled roles.`);
    }
  }

  const worktreeSpec = input.worktree ?? undefined;
  const isWorktree = Boolean(worktreeSpec);
  if (isWorktree && !worktreeSpec?.branch?.trim()) {
    throw new Error("worktree.branch is required when launching a managed worktree subagent.");
  }

  const effectiveBaseCwd = resolveEffectiveCwd(input.cwd ?? agentDefs?.cwd, parentCwd);
  const acceptSpec = input.accept ?? undefined;

  const [plan] = resolveRuntimePlans({
    explicitModel: input.model,
    explicitThinking: input.thinking,
    agentName: agentDefs?.name,
    agentModel: agentDefs?.model,
    agentThinking: agentDefs?.thinking,
    agentTask: agentDefs?.task,
    modelConfig: deps.config.models,
    parentModel: currentParentModelId(ctx),
    parentThinking: pi.getThinkingLevel() as ThinkingLevel,
    authenticatedModels: getAuthenticatedCatalog(ctx),
  });

  const sessionMode = resolveEffectiveSessionMode({
    explicitFork: input.fork,
    agentDefs,
  });
  const mode = resolveAgentMode({ mode: input.mode ?? agentDefs?.mode });
  const { interactive } = modeBehavior(mode);
  const closeOnDone = input.closeOnDone ?? deps.config.behavior.closeOnDone;

  const runId = randomUUID().slice(0, 8);
  const parentSessionDir = ctx.sessionManager.getSessionFile()
    ? dirname(ctx.sessionManager.getSessionFile()!)
    : undefined;
  const artifactDir = getArtifactDir({
    parentSessionDir,
    parentSessionId: ctx.sessionManager.getSessionId(),
  });

  let worktreeRecord: ManagedWorktreeRecord | undefined;
  let effectiveCwd = effectiveBaseCwd;
  if (worktreeSpec) {
    worktreeRecord = await createManagedWorktree({
      id: runId,
      name,
      sourceCwd: effectiveBaseCwd,
      branch: worktreeSpec.branch.trim(),
      base: worktreeSpec.base,
      parentSessionId: ctx.sessionManager.getSessionId(),
      agentDir,
      artifactDir,
    });
    effectiveCwd = worktreeRecord.path;
  }

  const localAgentDir = join(effectiveCwd, ".pi", "agent");
  const sessionFile = allocateChildSessionFile({
    parentSessionDir: existsSync(localAgentDir) ? join(localAgentDir, "sessions") : parentSessionDir,
    separateChildSessions: deps.config.behavior.separateChildSessions,
    id: runId,
  });
  seedChildSessionFile({
    childSessionFile: sessionFile,
    sessionMode,
    parentSessionFile: ctx.sessionManager.getSessionFile(),
    cwd: effectiveCwd,
  });

  const built = buildPiCommand({
    kind: "launch",
    id: runId,
    name,
    cwd: effectiveCwd,
    sessionFile,
    childEntryPath: deps.childEntryPath,
    artifactDir,
    localAgentDir,
    mode,
    closeOnDone,
    depth: depth + 1,
    prompt: buildTaskPrompt(input.task, mode, acceptSpec),
    model: plan.model,
    thinking: plan.thinking,
    fork: sessionMode === "fork",
    identity: agentDefs ? agentDefs.body : input.systemPrompt,
    systemPromptMode: agentDefs?.systemPromptMode,
    skills: input.skills ?? agentDefs?.skills,
    tools: input.tools ?? agentDefs?.tools,
    denyTools: resolveDenyTools(agentDefs),
    spawningDenied: agentDefs?.spawning === false,
    worktree: isWorktree,
    agent: agentDefs?.name,
    acceptCommand: acceptSpec?.run,
  });
  writeLaunchPolicy(sessionFile, built.piToolPolicy);

  const scriptPath = join(artifactDir, `launch-${runId}.sh`);
  const launched = await deps.surface.launchSurface(
    {
      name,
      cwd: effectiveCwd,
      scriptPath,
      scriptPreamble: built.scriptPreamble,
      command: built.command,
      worktreeSession: isWorktree,
      sessionLabel: isWorktree ? `${slugifyName(name, "wt")}-${slugifyName(worktreeSpec!.branch, "br")}` : undefined,
    },
    deps.config.panes,
  );

  if (worktreeRecord) {
    worktreeRecord = {
      ...worktreeRecord,
      rexSessionId: launched.sessionId,
      rexBlockId: launched.blockId,
    };
    upsertWorktreeRecord(worktreeRecord, agentDir);
  }

  const abortController = new AbortController();
  const running: RunningSubagent = {
    id: runId,
    name,
    agent: agentDefs?.name,
    rexSessionId: launched.sessionId,
    blockId: launched.blockId,
    cwd: effectiveCwd,
    sessionFile,
    sentinelFile: built.sentinelFile,
    activityFile: built.activityFile,
    mode,
    interactive,
    closeOnDone,
    idleReminder: INITIAL_IDLE_REMINDER,
    accept: acceptSpec,
    worktree: worktreeRecord,
    plan,
    lifecycle: createLifecycle(Date.now()),
    abortController,
  };

  deps.runtime.runningSubagents.set(runId, running);
  deps.runtime.onWidgetChange?.();
  void monitorOrdinaryRun(deps, running, agentDir);

  return {
    id: runId,
    name,
    status: "started",
    model: plan.model,
    thinking: plan.thinking,
    rexSessionId: launched.sessionId,
    blockId: launched.blockId,
    sessionFile,
    ...(worktreeRecord
      ? { worktreePath: worktreeRecord.path, worktreeBranch: worktreeRecord.branch }
      : {}),
  };
}

export async function monitorOrdinaryRun(
  deps: RunnerDependencies,
  running: RunningSubagent,
  agentDir: string,
): Promise<void> {
  const signal = running.abortController.signal;
  const watcher = getOrStartWatcher(deps.runtime, deps.surface, running.rexSessionId);

  try {
    const completion = await waitForCompletion(signal, {
      sessionFile: running.sessionFile,
      sentinelFile: running.sentinelFile,
      activityFile: running.activityFile,
      blockId: running.blockId,
      intervalMs: deps.config.supervision.pollIntervalMs,
      eventWatcher: watcher,
      inspectBlock: () => deps.surface.inspectBlock(running.rexSessionId, running.blockId),
      readTerminalTail: () => deps.surface.readScreen(running.rexSessionId, running.blockId, 80),
      onActivitySnapshot: (snapshot) => {
        running.lifecycle = observeActivity(running.lifecycle, snapshot);
        deps.runtime.onWidgetChange?.();
      },
      onBlockInspection: (inspection, observedAt) => {
        const res = observeBlockInspection(running.lifecycle, inspection, observedAt);
        running.lifecycle = res.lifecycle;
        maybeNotifyStallAndHang(deps, running, res.stallTransition);
        deps.runtime.onWidgetChange?.();
      },
      onTick: () => {
        maybeRemindInteractiveIdle(deps, running);
      },
    });

    if (signal.aborted || running.lifecycle.delivery === "suppressed") return;

    running.lifecycle = markCompletionDetected(running.lifecycle);
    deps.runtime.onWidgetChange?.();

    const wasCancelled = running.lifecycle.cancelRequestedAt !== undefined;
    const isError = !wasCancelled && (completion.reason === "error" || completion.exitCode !== 0);

    const plan = running.plan;
    let summary = completion.summary || findLastAssistantMessage(running.sessionFile) || "";
    if (!summary && isError) {
      const screen = await deps.surface.readScreen(running.rexSessionId, running.blockId, 120).catch(() => "");
      summary = screen.replace(/__REX_AGENT_DONE_\d+__/g, "").trim();
    }

    const outcome: SubagentResultDetails["outcome"] = wasCancelled
      ? "cancelled"
      : completion.reason === "ping"
        ? "help-request"
        : isError
          ? "failed"
          : "completed";

    const acceptResult = await verifyAcceptInParent({
      accept: running.accept,
      cwd: running.cwd,
      childOutcome: outcome,
      signal,
    });

    let worktreeInfo: SubagentResultDetails["worktree"] | undefined;
    if (running.worktree) {
      const updatedRecord: ManagedWorktreeRecord = {
        ...running.worktree,
        status: wasCancelled ? "cancelled" : "retained",
      };
      upsertWorktreeRecord(updatedRecord, agentDir);
      const wtInsp = await inspectWorktree(updatedRecord);
      worktreeInfo = {
        path: updatedRecord.path,
        branch: updatedRecord.branch,
        baseSha: updatedRecord.baseSha,
        headSha: wtInsp.headSha,
        commitsAhead: wtInsp.commitsAhead,
        cleanState: wtInsp.cleanState,
        rexSessionId: updatedRecord.rexSessionId,
      };
    }

    const keepOpen = resolvePaneKeepOpen({
      failed: isError,
      requestedKeepOpen: completion.keepOpen,
      closeOnDone: running.closeOnDone,
      worktree: Boolean(running.worktree),
    });

    if (!keepOpen && !running.worktree) {
      await deps.surface.closeBlock(running.rexSessionId, running.blockId).catch(() => {});
    }

    const durationMs = Date.now() - running.lifecycle.startedAt;
    running.lifecycle = markTerminalOutcome(
      running.lifecycle,
      outcome === "cancelled" ? "cancelled" : outcome === "failed" ? "failed" : "completed",
    );

    appendOutcomeLedger(
      {
        ts: new Date().toISOString(),
        runId: running.id,
        name: running.name,
        ...(running.agent ? { agent: running.agent } : {}),
        model: plan.model,
        thinking: plan.thinking,
        source: plan.source,
        ...(plan.taskCategory ? { taskCategory: plan.taskCategory } : {}),
        outcome:
          outcome === "cancelled"
            ? "cancelled"
            : outcome === "help-request"
              ? "help-request"
              : outcome === "failed"
                ? "error"
                : "completed",
        durationMs,
        ...(completion.errorMessage ? { errorKind: completion.errorMessage.slice(0, 120) } : {}),
      },
      { enabled: deps.config.outcomeLedger, agentDir },
    );

    const details: SubagentResultDetails = {
      id: running.id,
      name: running.name,
      ...(running.agent ? { agent: running.agent } : {}),
      model: plan.model,
      thinking: plan.thinking,
      outcome,
      durationMs,
      sessionFile: running.sessionFile,
      sessionId: running.rexSessionId,
      blockId: running.blockId,
      keepOpen,
      summary,
      ...(completion.errorMessage ? { errorMessage: completion.errorMessage } : {}),
      ...(completion.pingMessage !== undefined ? { pingMessage: completion.pingMessage } : {}),
      acceptResult,
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      ...(wasCancelled
        ? {
            cancellation: {
              requestedAt: running.lifecycle.cancelRequestedAt!,
              confirmedAt: Date.now(),
              termination: "confirmed",
            },
          }
        : {}),
    };

    deps.runtime.runningSubagents.delete(running.id);
    running.lifecycle = markDelivery(running.lifecycle, "delivered");
    deps.runtime.onWidgetChange?.();

    deliverCustomMessage(
      deps.runtime,
      REX_RESULT_MESSAGE_TYPE,
      formatResultMessageContent(details),
      details,
    );
  } catch (error) {
    if (signal.aborted || running.lifecycle.delivery === "suppressed") {
      deps.runtime.runningSubagents.delete(running.id);
      deps.runtime.onWidgetChange?.();
      return;
    }
    const plan = running.plan;
    const details: SubagentResultDetails = {
      id: running.id,
      name: running.name,
      ...(running.agent ? { agent: running.agent } : {}),
      model: plan.model,
      thinking: plan.thinking,
      outcome: "failed",
      durationMs: Date.now() - running.lifecycle.startedAt,
      sessionFile: running.sessionFile,
      sessionId: running.rexSessionId,
      blockId: running.blockId,
      keepOpen: true,
      summary: "",
      errorMessage: error instanceof Error ? error.message : String(error),
      acceptResult: { verdict: "skipped", command: running.accept?.run },
    };
    deps.runtime.runningSubagents.delete(running.id);
    deps.runtime.onWidgetChange?.();
    deliverCustomMessage(
      deps.runtime,
      REX_RESULT_MESSAGE_TYPE,
      formatResultMessageContent(details),
      details,
    );
  }
}

function maybeRemindInteractiveIdle(deps: RunnerDependencies, running: RunningSubagent, now = Date.now()): void {
  if (running.mode !== "interactive") return;
  const active = projectLifecycle(running.lifecycle, now).isActive;
  const step = stepIdleReminder(running.idleReminder, active, now);
  running.idleReminder = step.state;
  if (!step.remind) return;
  deliverCustomMessage(
    deps.runtime,
    REX_STATUS_MESSAGE_TYPE,
    interactiveIdleReminder(encodeHostValue(running.name, 80), running.id),
    { id: running.id, name: running.name, status: "idle-reminder" },
  );
}

function maybeNotifyStallAndHang(
  deps: RunnerDependencies,
  running: RunningSubagent,
  stallTransition: "entered" | "recovered" | null,
): void {
  if (!running.interactive && stallTransition === "entered") {
    deliverCustomMessage(
      deps.runtime,
      REX_STATUS_MESSAGE_TYPE,
      `Subagent "${encodeHostValue(running.name, 80)}" (${running.id}) appears stalled (Rex block inspection degraded). Inspect or stop it with rex_agent_stop({ scope: "run" }).`,
      { id: running.id, name: running.name, status: "stalled" },
    );
  } else if (!running.interactive && stallTransition === "recovered") {
    deliverCustomMessage(
      deps.runtime,
      REX_STATUS_MESSAGE_TYPE,
      `Subagent "${encodeHostValue(running.name, 80)}" (${running.id}) recovered from stalled state.`,
      { id: running.id, name: running.name, status: "recovered" },
    );
  }

  const hangMs = deps.config.supervision.hangWarningMinutes * 60_000;
  if (!running.interactive && !running.lifecycle.hangAdvisorySent && Date.now() - running.lifecycle.startedAt >= hangMs) {
    running.lifecycle.hangAdvisorySent = true;
    deliverCustomMessage(
      deps.runtime,
      REX_STATUS_MESSAGE_TYPE,
      `Subagent "${encodeHostValue(running.name, 80)}" (${running.id}) has been running for over ${deps.config.supervision.hangWarningMinutes} minutes.`,
      { id: running.id, name: running.name, status: "hang-advisory" },
    );
  }
}

export type AgentStopScope = "turn" | "run";

export interface AgentStopResult {
  id: string;
  name: string;
  scope: AgentStopScope;
  status: "interrupted" | "stopped" | "unconfirmed" | "already-terminal";
  error?: string;
}

export async function stopSubagent(
  deps: RunnerDependencies,
  target: { id?: string; name?: string; scope: AgentStopScope },
): Promise<AgentStopResult> {
  if (target.scope === "turn") {
    const res = await interruptSubagent(deps, target);
    return { scope: "turn", id: res.id, name: res.name, status: "interrupted" };
  }

  const res = await cancelSubagent(deps, target);
  if (res.status === "confirmed") {
    return { scope: "run", id: res.id, name: res.name, status: "stopped" };
  }
  return {
    scope: "run",
    id: res.id,
    name: res.name,
    status: res.status,
    ...(res.error ? { error: res.error } : {}),
  };
}

export async function interruptSubagent(
  deps: RunnerDependencies,
  target: { id?: string; name?: string },
): Promise<{ id: string; name: string; status: "interrupted" }> {
  const resolved = resolveRunTarget(deps.runtime, target);
  if (!resolved.ok) throw new Error(resolved.error);
  const run = resolved.run;
  await deps.surface.sendEscape(run.rexSessionId, run.blockId);
  run.lifecycle = markInterruptRequested(run.lifecycle);
  deps.runtime.onWidgetChange?.();
  return { id: run.id, name: run.name, status: "interrupted" };
}

export async function cancelSubagent(
  deps: RunnerDependencies,
  target: { id?: string; name?: string },
): Promise<{
  id: string;
  name: string;
  status: "confirmed" | "unconfirmed" | "already-terminal";
  error?: string;
}> {
  const resolved = resolveRunTarget(deps.runtime, target);
  if (!resolved.ok) {
    return {
      id: target.id ?? "",
      name: target.name ?? "",
      status: "already-terminal",
      error: resolved.error,
    };
  }
  const run = resolved.run;
  run.lifecycle = markCancelRequested(run.lifecycle);
  deps.runtime.onWidgetChange?.();

  try {
    if (run.worktree) {
      // Interrupt Pi without closing the worktree session.
      await deps.surface.sendEscape(run.rexSessionId, run.blockId).catch(() => {});
      await deps.surface.sendText(run.rexSessionId, run.blockId, "\u0003").catch(() => {});
    } else {
      await deps.surface.closeBlock(run.rexSessionId, run.blockId);
    }

    const deadline = Date.now() + 5_000;
    let confirmed = false;
    while (Date.now() < deadline) {
      if (existsSync(run.sentinelFile)) {
        confirmed = true;
        break;
      }
      const insp: BlockInspection = await deps.surface.inspectBlock(run.rexSessionId, run.blockId);
      if (insp.kind === "missing" || (insp.kind === "present" && insp.ended)) {
        confirmed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    if (!confirmed) {
      run.lifecycle = markCancelUnconfirmed(run.lifecycle);
      deps.runtime.onWidgetChange?.();
      return {
        id: run.id,
        name: run.name,
        status: "unconfirmed",
        error: 'Could not confirm process termination within 5s. Call rex_agent_stop({ scope: "run" }) again to retry.',
      };
    }

    return { id: run.id, name: run.name, status: "confirmed" };
  } catch (error) {
    run.lifecycle = markCancelUnconfirmed(run.lifecycle);
    deps.runtime.onWidgetChange?.();
    return {
      id: run.id,
      name: run.name,
      status: "unconfirmed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function resumeSubagent(
  deps: RunnerDependencies,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  input: {
    sessionPath: string;
    name?: string;
    message?: string;
    autoExit?: boolean;
  },
): Promise<{
  id: string;
  name: string;
  sessionFile: string;
  rexSessionId: string;
  blockId: string;
}> {
  deps.refreshConfig?.();
  const sessionPath = resolve(ctx.cwd, input.sessionPath.trim());
  if (!existsSync(sessionPath)) {
    throw new Error(`Session file does not exist: ${sessionPath}`);
  }
  const policy = readLaunchPolicy(sessionPath);
  if (policy.worktree) {
    throw new Error(
      `Refusing rex_agent_resume on a managed worktree session (${sessionPath}). Continue inside its retained Rex worktree session instead.`,
    );
  }

  const name = input.name?.trim() || "Resume";
  const mode: AgentMode = (input.autoExit ?? true) ? "task" : "interactive";
  const { interactive } = modeBehavior(mode);
  const closeOnDone = deps.config.behavior.closeOnDone;
  const runId = randomUUID().slice(0, 8);
  const parentSessionDir = ctx.sessionManager.getSessionFile()
    ? dirname(ctx.sessionManager.getSessionFile()!)
    : dirname(sessionPath);
  const artifactDir = getArtifactDir({
    parentSessionDir,
    parentSessionId: ctx.sessionManager.getSessionId(),
  });

  const built = buildPiCommand({
    kind: "resume",
    id: runId,
    name,
    cwd: ctx.cwd,
    sessionFile: sessionPath,
    childEntryPath: deps.childEntryPath,
    artifactDir,
    localAgentDir: join(ctx.cwd, ".pi", "agent"),
    mode,
    closeOnDone,
    depth: getCurrentDepth() + 1,
    message: input.message,
    policy,
  });

  const scriptPath = join(artifactDir, `resume-${runId}.sh`);
  const launched = await deps.surface.launchSurface(
    {
      name,
      cwd: ctx.cwd,
      scriptPath,
      scriptPreamble: built.scriptPreamble,
      command: built.command,
    },
    deps.config.panes,
  );

  const plan: RuntimeAttemptPlan = {
    model: currentParentModelId(ctx) ?? "default",
    provider: ctx.model?.provider ?? "",
    modelId: ctx.model?.id ?? "default",
    thinking: pi.getThinkingLevel() as ThinkingLevel,
    source: "parent",
  };

  const running: RunningSubagent = {
    id: runId,
    name,
    agent: policy.agent,
    rexSessionId: launched.sessionId,
    blockId: launched.blockId,
    cwd: ctx.cwd,
    sessionFile: sessionPath,
    sentinelFile: built.sentinelFile,
    activityFile: built.activityFile,
    mode,
    interactive,
    closeOnDone,
    idleReminder: INITIAL_IDLE_REMINDER,
    plan,
    lifecycle: createLifecycle(Date.now()),
    abortController: new AbortController(),
  };

  deps.runtime.runningSubagents.set(runId, running);
  deps.runtime.onWidgetChange?.();

  void monitorOrdinaryRun(deps, running, deps.agentDir ?? resolveAgentConfigDir());

  return {
    id: runId,
    name,
    sessionFile: sessionPath,
    rexSessionId: launched.sessionId,
    blockId: launched.blockId,
  };
}
