import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RexEventWatcher, type BlockInspection } from "../rex/inspect.ts";
import type { RexOscStatusTracker } from "../rex/osc-status.ts";
import { RexSurfaceProvider } from "../rex/surface.ts";
import { getHarnessDriver } from "../harness/registry.ts";
import type { SubagentLaunchContext } from "../harness/types.ts";
import { acceptHintText, formatAcceptLine, verifyAcceptInParent, type AcceptResult, type AcceptSpec } from "./accept.ts";
import {
  loadAgentDefinition,
  resolveDenyTools,
  resolveEffectiveSessionMode,
  type AgentDefinition,
} from "./catalog.ts";
import {
  readActivitySnapshot,
  resolvePaneKeepOpen,
  waitForCompletion,
  type CompletionResult,
} from "./completion.ts";
import {
  resolveAgentConfigDir,
  type RexAgentsConfig,
  type ThinkingLevel,
} from "./config.ts";
import { NEXT_STEP_DOCTOR, appendNextStep, encodeHostValue, sanitizeReportBody, shellQuote, slugifyName } from "./host-text.ts";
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
import {
  NoticeRateLimiter,
  appendPersistentInbox,
  getPersistentInboxPath,
  getPersistentNoticesPath,
  getPersistentOutboxPath,
  readJsonlSinceSeq,
  type PersistentNoticeEvent,
  type PersistentOutboxEvent,
} from "./persistent.ts";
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
  attemptedModels: string[];
  cancellation?: {
    requestedAt: number;
    confirmedAt?: number;
    termination: "confirmed" | "unconfirmed";
  };
  persistent?: {
    generationId: string;
    taskId: string;
    completedTasks: number;
  };
}

export interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  cli: string;
  supportsTurnInterrupt: boolean;
  rexSessionId: string;
  windowId: string;
  blockId: string;
  worktreeSession: boolean;
  cwd: string;
  sessionFile: string;
  artifactDir: string;
  sentinelFile: string;
  activityFile?: string;
  mode: AgentMode;
  interactive: boolean;
  autoExit: boolean;
  closeOnDone: boolean;
  persistent: boolean;
  idleReminder: IdleReminderState;
  notify: boolean;
  accept?: AcceptSpec;
  worktree?: ManagedWorktreeRecord;
  plans: RuntimeAttemptPlan[];
  planIndex: number;
  attemptedModels: string[];
  lifecycle: SubagentLifecycle;
  abortController: AbortController;
  launchOptionsSnapshot: SubagentLaunchInput;
  persistentState?: {
    generationId: string;
    status: "working" | "idle" | "stop-pending" | "stopped" | "stalled" | "crashed";
    completedTasks: number;
    currentTaskId?: string;
    inboxSeq: number;
    outboxSeq: number;
    noticeSeq: number;
    inboxFile: string;
    outboxFile: string;
    noticesFile: string;
    noticeLimiter: NoticeRateLimiter;
    stopWaiters: Array<(ok: boolean) => void>;
  };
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
  surface?: RexSurfaceProvider;
  oscTracker?: RexOscStatusTracker;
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
  mode?: AgentMode;
  interactive?: boolean;
  persistent?: boolean;
  notify?: boolean;
  worktree?: WorktreeSpec | null;
  accept?: AcceptSpec | null;
  closeOnDone?: boolean;
  resumeSessionId?: string;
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
  const raw = process.env.PI_REX_AGENT_DEPTH ?? process.env.PI_SUBAGENT_DEPTH ?? "0";
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function hasActiveNonPersistentChildren(runtime = getOrCreateRuntimeState()): boolean {
  for (const child of runtime.runningSubagents.values()) {
    if (child.persistent) continue;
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
  runtime.oscTracker?.clearAll();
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

function buildRoleAndHints(options: {
  identity: string | null;
  mode: AgentMode;
  notify: boolean;
  accept?: AcceptSpec;
}): { roleBlock: string; modeHint: string; summaryInstruction: string } {
  const roleBlock = options.identity ? options.identity : "";
  let modeHint: string;
  switch (options.mode) {
    case "specialist":
      modeHint =
        "You are a persistent Rex specialist. Complete this task thoroughly, then wait at rest for the next task. " +
        "Call rex_agent_ping({ message }) only if blocked on parent input." +
        (options.notify ? " Use rex_agent_notify({ message }) for urgent background updates between tasks." : "");
      break;
    case "task":
      modeHint =
        "Complete your task autonomously. Your session will finalize automatically when your response settles. " +
        "If you hit an unrecoverable blocker requiring parent guidance, call rex_agent_ping({ message }).";
      break;
    case "interactive":
      modeHint =
        "Collaborate with the user if needed. Finish with /rex-done or rex_agent_done({ summary }). " +
        "The result returns to the parent. Call rex_agent_ping({ message }) if blocked on parent input.";
      break;
    default: {
      const unreachable: never = options.mode;
      modeHint = unreachable;
    }
  }

  const acceptNote = options.accept?.run ? `\n\n${acceptHintText(options.accept.run)}` : "";

  const summaryInstruction =
    `Provide a clear, concise final response summarizing concrete findings, modified files, and verification results.${acceptNote}`;

  return { roleBlock, modeHint, summaryInstruction };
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
  if (details.keepOpen && !details.persistent && !details.worktree) {
    meta.push(`paneOpen=true (session=${details.sessionId}, block=${details.blockId})`);
  }
  if (details.worktree) {
    meta.push(
      `worktree=${encodeHostValue(details.worktree.path, 300)} (branch=${encodeHostValue(details.worktree.branch, 120)}, state=${details.worktree.cleanState}, commitsAhead=${details.worktree.commitsAhead ?? "unknown"}, rexSession=${details.worktree.rexSessionId ?? "none"})`,
    );
  }
  if (details.attemptedModels.length > 1) {
    meta.push(`attempted=${details.attemptedModels.join(" -> ")}`);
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
  deprecation?: string;
}> {
  deps.refreshConfig?.();
  const depth = getCurrentDepth();
  if (depth >= deps.config.spawning.maxDepth) {
    throw new Error(
      `Maximum subagent nesting depth (${deps.config.spawning.maxDepth}) reached at depth ${depth}.`,
    );
  }

  const name = input.name.trim() || "rex-agent";
  const notify = Boolean(input.notify);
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

  const plans = resolveRuntimePlans({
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
    isWorktree,
  });

  const sessionMode = resolveEffectiveSessionMode({
    explicitFork: input.fork,
    agentDefs,
  });
  const resolvedMode = resolveAgentMode({
    mode: input.mode,
    persistent: input.persistent,
    interactive: input.interactive,
    roleAutoExit: agentDefs?.autoExit,
    roleInteractive: agentDefs?.interactive,
  });
  const behavior = modeBehavior(resolvedMode.mode);
  const persistent = behavior.persistent;
  const effectiveAutoExit = behavior.autoExit;
  const effectiveInteractive = behavior.interactive;

  if (persistent) {
    const activePersistent = [...deps.runtime.runningSubagents.values()].filter(
      (run) => run.persistent && run.persistentState?.status !== "stopped" && run.persistentState?.status !== "crashed",
    ).length;
    if (activePersistent >= deps.config.persistent.maxAgents) {
      throw new Error(
        `Persistent specialist limit (${deps.config.persistent.maxAgents}) reached. Stop an existing specialist with rex_agent_stop first.`,
      );
    }
  }
  const closeOnDone = input.closeOnDone ?? deps.config.behavior.closeOnDone;
  const denySet = resolveDenyTools(agentDefs);
  const spawningDenied = agentDefs?.spawning === false;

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
  const driver = getHarnessDriver(agentDefs?.cli, agentDefs?.commandTemplate);
  const piWorktree = isWorktree && driver.id === "pi";
  const subagentSessionFile = piWorktree
    ? ""
    : allocateChildSessionFile({
        parentSessionDir: existsSync(localAgentDir) ? join(localAgentDir, "sessions") : parentSessionDir,
        separateChildSessions: deps.config.behavior.separateChildSessions,
        id: runId,
      });

  if (!piWorktree) {
    seedChildSessionFile({
      childSessionFile: subagentSessionFile,
      sessionMode,
      parentSessionFile: ctx.sessionManager.getSessionFile(),
      cwd: effectiveCwd,
    });
  }

  const initialPlan = plans[0];
  const identity = agentDefs ? (agentDefs.body ?? null) : (input.systemPrompt ?? null);
  const taskDelivery: "direct" | "artifact" =
    sessionMode === "fork" || driver.id !== "pi" ? (driver.id === "pi" ? "direct" : "artifact") : "artifact";
  const hints = buildRoleAndHints({
    identity,
    mode: resolvedMode.mode,
    notify,
    accept: acceptSpec,
  });

  const inboxFile = persistent ? getPersistentInboxPath(artifactDir, runId) : undefined;
  const outboxFile = persistent ? getPersistentOutboxPath(artifactDir, runId) : undefined;
  const noticesFile = persistent && notify ? getPersistentNoticesPath(artifactDir, runId) : undefined;
  const initialTaskId = persistent ? `task-${runId}-1` : undefined;

  const launchCtx: SubagentLaunchContext = {
    id: runId,
    name,
    task: input.task,
    ...(agentDefs ? { agent: agentDefs.name, agentDefs } : {}),
    runtimePlan: initialPlan,
    parentThinking: pi.getThinkingLevel() as ThinkingLevel,
    artifactDir,
    sessionDir: dirname(subagentSessionFile),
    subagentSessionFile,
    effectiveCwd,
    localAgentDir: existsSync(localAgentDir) ? localAgentDir : undefined,
    mode: resolvedMode.mode,
    effectiveAutoExit,
    effectiveInteractive,
    closeOnDone,
    inheritsConversationContext: sessionMode === "fork",
    taskDelivery,
    denySet,
    spawningDenied,
    identity: driver.id === "pi" && sessionMode !== "fork" ? identity : undefined,
    systemPromptMode: agentDefs?.systemPromptMode,
    roleBlock: hints.roleBlock,
    modeHint: hints.modeHint,
    summaryInstruction: hints.summaryInstruction,
    childEntryPath: deps.childEntryPath,
    depth: depth + 1,
    persistent,
    notify,
    initialTaskId,
    inboxFile,
    outboxFile,
    noticesFile,
    acceptCommand: acceptSpec?.run,
    toolsOverride: input.tools,
    skillsOverride: input.skills,
    resumeSessionId: input.resumeSessionId,
    isWorktree,
    parentSessionFile: ctx.sessionManager.getSessionFile(),
    sessionMode,
  };

  const built = driver.buildCommand(launchCtx);
  const sessionFile = built.sessionFile ?? subagentSessionFile;
  if (!sessionFile) {
    throw new Error(appendNextStep("Pi worktree launch did not create a session file.", NEXT_STEP_DOCTOR));
  }
  if (built.piToolPolicy) {
    writeLaunchPolicy(sessionFile, built.piToolPolicy);
  }

  const scriptPath = join(artifactDir, `launch-${runId}-1.sh`);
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
    task: input.task,
    ...(agentDefs ? { agent: agentDefs.name } : {}),
    cli: driver.id,
    supportsTurnInterrupt: driver.supportsTurnInterrupt,
    rexSessionId: launched.sessionId,
    windowId: launched.windowId,
    blockId: launched.blockId,
    worktreeSession: launched.worktreeSession,
    cwd: effectiveCwd,
    sessionFile,
    artifactDir,
    sentinelFile: built.sentinelFile,
    activityFile: built.activityFile,
    mode: resolvedMode.mode,
    interactive: effectiveInteractive,
    autoExit: effectiveAutoExit,
    closeOnDone,
    persistent,
    idleReminder: INITIAL_IDLE_REMINDER,
    notify,
    accept: acceptSpec,
    worktree: worktreeRecord,
    plans,
    planIndex: 0,
    attemptedModels: [initialPlan.model],
    lifecycle: createLifecycle(Date.now()),
    abortController,
    launchOptionsSnapshot: input,
    ...(persistent
      ? {
          persistentState: {
            generationId: `gen-${runId}`,
            status: "working",
            completedTasks: 0,
            currentTaskId: initialTaskId,
            inboxSeq: 0,
            outboxSeq: 0,
            noticeSeq: 0,
            inboxFile: inboxFile!,
            outboxFile: outboxFile!,
            noticesFile: noticesFile ?? getPersistentNoticesPath(artifactDir, runId),
            noticeLimiter: new NoticeRateLimiter(
              deps.config.persistent.maxNotices,
              deps.config.persistent.noticeMinIntervalMs,
            ),
            stopWaiters: [],
          },
        }
      : {}),
  };

  deps.runtime.runningSubagents.set(runId, running);
  deps.runtime.oscTracker?.reportChild(runId, {
    state: "working",
    title: name,
    msg: `Starting ${initialPlan.model}`,
  });
  deps.runtime.onWidgetChange?.();

  if (persistent) {
    void monitorPersistentRun(deps, running, driver.extractResult?.bind(driver), agentDir);
  } else {
    void monitorOrdinaryRun(deps, running, agentDefs, driver.id, driver.extractResult?.bind(driver), agentDir);
  }

  return {
    id: runId,
    name,
    status: "started",
    model: initialPlan.model,
    thinking: initialPlan.thinking,
    rexSessionId: launched.sessionId,
    blockId: launched.blockId,
    sessionFile,
    ...(worktreeRecord
      ? { worktreePath: worktreeRecord.path, worktreeBranch: worktreeRecord.branch }
      : {}),
    ...(resolvedMode.deprecation ? { deprecation: resolvedMode.deprecation } : {}),
  };
}

export async function monitorOrdinaryRun(
  deps: RunnerDependencies,
  running: RunningSubagent,
  agentDefs: AgentDefinition | null,
  cli: string,
  extractResult: ((ctx: {
    id: string;
    name: string;
    sessionFile: string;
    completionResult: CompletionResult;
    readScreen: (lines?: number) => Promise<string>;
  }) => Promise<{ summary: string } | null> | { summary: string } | null) | undefined,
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
        syncChildOscStatus(deps.runtime.oscTracker, running);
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

    // Try next candidate in fallback chain if eligible
    if (
      isError &&
      !running.worktree &&
      running.planIndex + 1 < running.plans.length &&
      running.lifecycle.cancelRequestedAt === undefined
    ) {
      await advanceFallbackAttempt(deps, running, agentDefs, cli, agentDir);
      return;
    }

    const currentPlan = running.plans[running.planIndex];
    let summary = "";
    if (extractResult) {
      try {
        const extracted = await extractResult({
          id: running.id,
          name: running.name,
          sessionFile: running.sessionFile,
          completionResult: completion,
          readScreen: (lines) => deps.surface.readScreen(running.rexSessionId, running.blockId, lines),
        });
        summary = extracted?.summary ?? "";
      } catch {
        summary = "";
      }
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
        model: currentPlan.model,
        thinking: currentPlan.thinking,
        source: currentPlan.source,
        ...(currentPlan.taskCategory ? { taskCategory: currentPlan.taskCategory } : {}),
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
      model: currentPlan.model,
      thinking: currentPlan.thinking,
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
      attemptedModels: [...running.attemptedModels],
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

    deps.runtime.oscTracker?.clearChild(running.id);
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
      deps.runtime.oscTracker?.clearChild(running.id);
      deps.runtime.runningSubagents.delete(running.id);
      deps.runtime.onWidgetChange?.();
      return;
    }
    const plan = running.plans[running.planIndex];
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
      attemptedModels: [...running.attemptedModels],
    };
    deps.runtime.oscTracker?.clearChild(running.id);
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

async function advanceFallbackAttempt(
  deps: RunnerDependencies,
  running: RunningSubagent,
  agentDefs: AgentDefinition | null,
  cli: string,
  agentDir: string,
): Promise<void> {
  const prevPlan = running.plans[running.planIndex];
  appendOutcomeLedger(
    {
      ts: new Date().toISOString(),
      runId: running.id,
      name: running.name,
      ...(running.agent ? { agent: running.agent } : {}),
      model: prevPlan.model,
      thinking: prevPlan.thinking,
      source: prevPlan.source,
      ...(prevPlan.taskCategory ? { taskCategory: prevPlan.taskCategory } : {}),
      outcome: "error",
      durationMs: Date.now() - running.lifecycle.startedAt,
      errorKind: "fallback-advanced",
    },
    { enabled: deps.config.outcomeLedger, agentDir },
  );

  await deps.surface.closeBlock(running.rexSessionId, running.blockId).catch(() => {});

  running.planIndex += 1;
  const nextPlan = running.plans[running.planIndex];
  running.attemptedModels.push(nextPlan.model);

  const driver = getHarnessDriver(cli, agentDefs?.commandTemplate);
  const newSession = allocateChildSessionFile({
    parentSessionDir: dirname(running.sessionFile),
    separateChildSessions: false,
    id: `${running.id}-fb${running.planIndex}`,
  });
  running.sessionFile = newSession;
  const denySet = resolveDenyTools(agentDefs);
  const identity = agentDefs ? (agentDefs.body ?? null) : (running.launchOptionsSnapshot.systemPrompt ?? null);
  const hints = buildRoleAndHints({
    identity,
    mode: running.mode,
    notify: false,
    accept: running.accept,
  });

  const built = driver.buildCommand({
    id: running.id,
    name: running.name,
    task: running.task,
    ...(agentDefs ? { agent: agentDefs.name, agentDefs } : {}),
    runtimePlan: nextPlan,
    parentThinking: nextPlan.thinking,
    artifactDir: running.artifactDir,
    sessionDir: dirname(newSession),
    subagentSessionFile: newSession,
    effectiveCwd: running.cwd,
    mode: running.mode,
    effectiveAutoExit: running.autoExit,
    effectiveInteractive: running.interactive,
    closeOnDone: running.closeOnDone,
    inheritsConversationContext: false,
    taskDelivery: driver.id === "pi" ? "artifact" : "artifact",
    denySet,
    spawningDenied: agentDefs?.spawning === false,
    identity: driver.id === "pi" ? identity : undefined,
    systemPromptMode: agentDefs?.systemPromptMode,
    roleBlock: hints.roleBlock,
    modeHint: hints.modeHint,
    summaryInstruction: hints.summaryInstruction,
    childEntryPath: deps.childEntryPath,
    depth: getCurrentDepth() + 1,
    persistent: false,
    notify: false,
    acceptCommand: running.accept?.run,
    toolsOverride: running.launchOptionsSnapshot.tools,
    skillsOverride: running.launchOptionsSnapshot.skills,
    isWorktree: false,
  });

  if (built.piToolPolicy) {
    writeLaunchPolicy(newSession, built.piToolPolicy);
  }
  const scriptPath = join(running.artifactDir, `launch-${running.id}-${running.planIndex + 1}.sh`);
  const launched = await deps.surface.launchSurface(
    {
      name: running.name,
      cwd: running.cwd,
      scriptPath,
      scriptPreamble: built.scriptPreamble,
      command: built.command,
      worktreeSession: false,
    },
    deps.config.panes,
  );
  running.rexSessionId = launched.sessionId;
  running.windowId = launched.windowId;
  running.blockId = launched.blockId;
  running.sentinelFile = built.sentinelFile;
  running.activityFile = built.activityFile;
  running.lifecycle = createLifecycle(Date.now());
  running.idleReminder = INITIAL_IDLE_REMINDER;
  deps.runtime.onWidgetChange?.();

  void monitorOrdinaryRun(deps, running, agentDefs, cli, driver.extractResult?.bind(driver), agentDir);
}

async function monitorPersistentRun(
  deps: RunnerDependencies,
  running: RunningSubagent,
  extractResult: ((ctx: {
    id: string;
    name: string;
    sessionFile: string;
    completionResult: CompletionResult;
    readScreen: (lines?: number) => Promise<string>;
  }) => Promise<{ summary: string } | null> | { summary: string } | null) | undefined,
  agentDir: string,
): Promise<void> {
  const signal = running.abortController.signal;
  const pState = running.persistentState!;
  const watcher = getOrStartWatcher(deps.runtime, deps.surface, running.rexSessionId);

  const pollOnce = async () => {
    // 1. Outbox events (task completions / help pings)
    const outEvents = readJsonlSinceSeq<PersistentOutboxEvent>(pState.outboxFile, pState.outboxSeq);
    for (const ev of outEvents) {
      pState.outboxSeq = Math.max(pState.outboxSeq, ev.seq);
      pState.status = "idle";
      pState.completedTasks += ev.type === "done" ? 1 : 0;

      const lastSummary =
        ev.summary ??
        (extractResult
          ? (
              await extractResult({
                id: running.id,
                name: running.name,
                sessionFile: running.sessionFile,
                completionResult: { reason: ev.type === "ping" ? "ping" : ev.type, exitCode: ev.type === "error" ? 1 : 0 },
                readScreen: (lines) => deps.surface.readScreen(running.rexSessionId, running.blockId, lines),
              })
            )?.summary ?? ""
          : findLastAssistantMessage(running.sessionFile) ?? "");

      const plan = running.plans[running.planIndex];
      const outcome: SubagentResultDetails["outcome"] =
        ev.type === "ping" ? "help-request" : ev.type === "error" ? "failed" : "completed";

      const acceptResult = await verifyAcceptInParent({
        accept: running.accept,
        cwd: running.cwd,
        childOutcome: outcome,
        signal,
      });

      const details: SubagentResultDetails = {
        id: running.id,
        name: running.name,
        ...(running.agent ? { agent: running.agent } : {}),
        model: plan.model,
        thinking: plan.thinking,
        outcome,
        durationMs: Date.now() - running.lifecycle.startedAt,
        sessionFile: running.sessionFile,
        sessionId: running.rexSessionId,
        blockId: running.blockId,
        keepOpen: true,
        summary: lastSummary,
        ...(ev.errorMessage ? { errorMessage: ev.errorMessage } : {}),
        ...(ev.pingMessage ? { pingMessage: ev.pingMessage } : {}),
        acceptResult,
        attemptedModels: [...running.attemptedModels],
        persistent: {
          generationId: pState.generationId,
          taskId: ev.taskId,
          completedTasks: pState.completedTasks,
        },
      };

      deps.runtime.oscTracker?.reportChild(running.id, {
        state: "idle",
        title: running.name,
        msg: `Idle (${pState.completedTasks} tasks completed)`,
      });
      deps.runtime.onWidgetChange?.();
      deliverCustomMessage(
        deps.runtime,
        REX_RESULT_MESSAGE_TYPE,
        formatResultMessageContent(details),
        details,
      );
    }

    // 2. Inter-task notices (when notify: true)
    if (running.notify) {
      const notices = readJsonlSinceSeq<PersistentNoticeEvent>(pState.noticesFile, pState.noticeSeq);
      for (const notice of notices) {
        pState.noticeSeq = Math.max(pState.noticeSeq, notice.seq);
        const gate = pState.noticeLimiter.tryConsume();
        if (!gate.allowed) continue;
        deliverCustomMessage(
          deps.runtime,
          REX_STATUS_MESSAGE_TYPE,
          `[Rex specialist "${encodeHostValue(running.name, 80)}" notice #${gate.count}]\n${sanitizeReportBody(notice.message, 2000)}`,
          { id: running.id, name: running.name, noticeCount: gate.count },
        );
      }
    }

    // 3. Activity & block liveness
    const activity = readActivitySnapshot(running.activityFile);
    if (activity) {
      running.lifecycle = observeActivity(running.lifecycle, activity);
    }
    const inspection = await deps.surface.inspectBlock(running.rexSessionId, running.blockId);
    const res = observeBlockInspection(running.lifecycle, inspection);
    running.lifecycle = res.lifecycle;
    maybeNotifyStallAndHang(deps, running, res.stallTransition);
    deps.runtime.onWidgetChange?.();

    if (inspection.kind === "missing" || (inspection.kind === "present" && inspection.ended)) {
      if (pState.status === "stop-pending") {
        pState.status = "stopped";
        for (const resolveWaiter of pState.stopWaiters.splice(0)) resolveWaiter(true);
        if (!running.worktree) {
          await deps.surface.closeBlock(running.rexSessionId, running.blockId).catch(() => {});
        }
        deps.runtime.oscTracker?.clearChild(running.id);
        deps.runtime.runningSubagents.delete(running.id);
        deps.runtime.onWidgetChange?.();
        return true;
      }
      pState.status = "crashed";
      deps.runtime.oscTracker?.clearChild(running.id);
      deps.runtime.runningSubagents.delete(running.id);
      deps.runtime.onWidgetChange?.();
      deliverCustomMessage(
        deps.runtime,
        REX_STATUS_MESSAGE_TYPE,
        `Persistent specialist "${encodeHostValue(running.name, 80)}" (${running.id}) exited unexpectedly without rex_agent_stop.`,
        { id: running.id, name: running.name, crashed: true },
      );
      return true;
    }

    return false;
  };

  const unsub = watcher?.subscribe(running.blockId, () => {
    // passive acceleration; loop checks periodically as well
  });

  try {
    while (!signal.aborted) {
      const finished = await pollOnce();
      if (finished) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, deps.config.supervision.pollIntervalMs);
        t.unref?.();
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        }, { once: true });
      });
    }
  } finally {
    unsub?.();
    if (signal.aborted) {
      for (const waiter of pState.stopWaiters.splice(0)) waiter(false);
    }
    void agentDir;
  }
}

function syncChildOscStatus(tracker: RexOscStatusTracker | undefined, running: RunningSubagent): void {
  if (!tracker) return;
  const proj = projectLifecycle(running.lifecycle);
  if (proj.label === "blocked") {
    tracker.reportChild(running.id, {
      state: "blocked",
      kind: "question",
      title: running.name,
      msg: proj.detail || "Waiting on user",
    });
  } else if (proj.label === "waiting for you" || proj.label === "interrupted") {
    tracker.reportChild(running.id, {
      state: "idle",
      title: running.name,
      msg: proj.label,
    });
  } else if (proj.label === "stalled") {
    tracker.reportChild(running.id, {
      state: "error",
      title: running.name,
      msg: "Block inspection stalled",
    });
  } else if (proj.isActive) {
    tracker.reportChild(running.id, {
      state: "working",
      title: running.name,
      msg: proj.detail ? `${proj.label}: ${proj.detail}` : proj.label,
    });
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
      `Subagent "${encodeHostValue(running.name, 80)}" (${running.id}) appears stalled (Rex block inspection degraded). Inspect or cancel with rex_agent_cancel.`,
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
  status: "interrupted" | "stopped" | "unconfirmed" | "already-terminal" | "stalled";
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

  const resolved = resolveRunTarget(deps.runtime, target);
  if (!resolved.ok) {
    return {
      scope: "run",
      id: target.id ?? "",
      name: target.name ?? "",
      status: "already-terminal",
      error: resolved.error,
    };
  }
  if (resolved.run.persistent) {
    const res = await stopPersistentSpecialist(deps, target);
    return {
      scope: "run",
      id: res.id,
      name: res.name,
      status: res.status === "stopped" ? "stopped" : "stalled",
    };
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
  if (!run.supportsTurnInterrupt) {
    throw new Error(`Subagent "${run.name}" runs on ${run.cli}, which does not support Escape turn-only interrupts.`);
  }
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
  if (run.persistent) {
    throw new Error(`"${run.name}" is a persistent specialist. Use rex_agent_stop instead of rex_agent_cancel.`);
  }

  // Record cancel intent BEFORE killing so fallback cannot advance.
  run.lifecycle = markCancelRequested(run.lifecycle);
  deps.runtime.onWidgetChange?.();

  try {
    if (run.worktree) {
      // Worktree keeps its session & checkout; send Ctrl-C + exit shell / interrupt pi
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
      if (run.worktree) {
        if (
          insp.kind === "missing" ||
          (insp.kind === "present" &&
            (!insp.alive || (insp.foregroundPid !== undefined && insp.childPid !== undefined && insp.foregroundPid === insp.childPid)))
        ) {
          confirmed = true;
          break;
        }
      } else if (insp.kind === "missing" || (insp.kind === "present" && insp.ended)) {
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
        error: "Could not confirm process termination within 5s. Call rex_agent_cancel again to retry.",
      };
    }

    // Trigger immediate completion delivery for cancelled run if monitor hasn't already settled it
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

export async function sendToPersistentSpecialist(
  deps: RunnerDependencies,
  target: { id?: string; name?: string; message: string },
): Promise<{ id: string; name: string; status: "sent" | "rejected-busy"; taskId?: string; reason?: string }> {
  const resolved = resolveRunTarget(deps.runtime, target);
  if (!resolved.ok) throw new Error(resolved.error);
  const run = resolved.run;
  if (!run.persistent || !run.persistentState) {
    throw new Error(`"${run.name}" is not a persistent specialist. Use rex_agent_resume after it exits.`);
  }
  const p = run.persistentState;
  if (p.status !== "idle") {
    return {
      id: run.id,
      name: run.name,
      status: "rejected-busy",
      reason: `Specialist state is "${p.status}"; wait for its active task to finish before sending another.`,
    };
  }

  p.inboxSeq += 1;
  const taskId = `task-${run.id}-${p.inboxSeq + 1}`;
  p.currentTaskId = taskId;
  p.status = "working";
  appendPersistentInbox(p.inboxFile, {
    seq: p.inboxSeq,
    type: "task",
    taskId,
    message: target.message,
    sentAt: Date.now(),
  });
  deps.runtime.oscTracker?.reportChild(run.id, {
    state: "working",
    title: run.name,
    msg: `Task ${taskId}`,
  });
  deps.runtime.onWidgetChange?.();
  return { id: run.id, name: run.name, status: "sent", taskId };
}

export async function stopPersistentSpecialist(
  deps: RunnerDependencies,
  target: { id?: string; name?: string },
): Promise<{ id: string; name: string; status: "stopped" | "stalled" }> {
  const resolved = resolveRunTarget(deps.runtime, target);
  if (!resolved.ok) throw new Error(resolved.error);
  const run = resolved.run;
  if (!run.persistent || !run.persistentState) {
    throw new Error(`"${run.name}" is not a persistent specialist.`);
  }
  const p = run.persistentState;
  p.status = "stop-pending";
  p.inboxSeq += 1;
  appendPersistentInbox(p.inboxFile, {
    seq: p.inboxSeq,
    type: "stop",
    sentAt: Date.now(),
  });
  deps.runtime.onWidgetChange?.();

  const confirmed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    timer.unref?.();
    p.stopWaiters.push((ok) => {
      clearTimeout(timer);
      resolve(ok);
    });
  });

  if (!confirmed) {
    p.status = "stalled";
    deps.runtime.onWidgetChange?.();
    return { id: run.id, name: run.name, status: "stalled" };
  }
  return { id: run.id, name: run.name, status: "stopped" };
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
  const sessionPath = input.sessionPath.trim();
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
  const autoExit = input.autoExit ?? true;
  const resumeMode: AgentMode = autoExit ? "task" : "interactive";
  const resumeBehavior = modeBehavior(resumeMode);
  const runId = randomUUID().slice(0, 8);
  const parentSessionDir = ctx.sessionManager.getSessionFile()
    ? dirname(ctx.sessionManager.getSessionFile()!)
    : dirname(sessionPath);
  const artifactDir = getArtifactDir({
    parentSessionDir,
    parentSessionId: ctx.sessionManager.getSessionId(),
  });

  const piBin = process.env.PI_BIN?.trim() || "pi";
  const activityFile = join(artifactDir, `activity-${runId}.json`);
  const sentinelFile = join(artifactDir, `sentinel-${runId}.done`);
  const parts = [
    shellQuote(piBin),
    "--session",
    shellQuote(sessionPath),
    "-e",
    shellQuote(deps.childEntryPath),
  ];
  if (policy.tools !== null) {
    parts.push("--tools", shellQuote(policy.tools));
  }
  if (input.message && input.message.trim()) {
    const ctxDir = join(artifactDir, "context");
    mkdirSync(ctxDir, { recursive: true, mode: 0o700 });
    const msgFile = join(ctxDir, `resume-${runId}.md`);
    writeFileSync(msgFile, input.message.trim(), { mode: 0o600 });
    parts.push(shellQuote(`@${msgFile}`));
  }

  const preamble = [
    "export PI_PROGRAM_STATUS=1",
    `export PI_DENY_TOOLS=${shellQuote(policy.denyTools.join(","))}`,
    `export PI_REX_AGENT_ID=${shellQuote(runId)}`,
    `export PI_REX_AGENT_NAME=${shellQuote(name)}`,
    ...(policy.agent ? [`export PI_REX_AGENT_AGENT=${shellQuote(policy.agent)}`] : []),
    `export PI_REX_AGENT_MODE=${shellQuote(resumeMode)}`,
    ...(resumeBehavior.autoExit ? ["export PI_REX_AGENT_AUTO_EXIT=1"] : []),
    `export PI_REX_AGENT_CLOSE_ON_DONE=${deps.config.behavior.closeOnDone ? "1" : "0"}`,
    `export PI_REX_AGENT_DEPTH=${String(getCurrentDepth() + 1)}`,
    `export PI_REX_AGENT_SESSION=${shellQuote(sessionPath)}`,
    `export PI_REX_AGENT_ACTIVITY_FILE=${shellQuote(activityFile)}`,
  ].join("\n");

  const command = [
    `cd ${shellQuote(ctx.cwd)}`,
    parts.join(" "),
    "__rex_exit=$?",
    'echo "__REX_AGENT_DONE_${__rex_exit}__"',
    `printf '%s\\n' "$__rex_exit" > ${shellQuote(sentinelFile)}`,
  ].join("\n");

  const scriptPath = join(artifactDir, `resume-${runId}.sh`);
  const launched = await deps.surface.launchSurface(
    {
      name,
      cwd: ctx.cwd,
      scriptPath,
      scriptPreamble: preamble,
      command,
      worktreeSession: false,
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
    task: input.message ?? "(resumed session)",
    ...(policy.agent ? { agent: policy.agent } : {}),
    cli: "pi",
    supportsTurnInterrupt: true,
    rexSessionId: launched.sessionId,
    windowId: launched.windowId,
    blockId: launched.blockId,
    worktreeSession: false,
    cwd: ctx.cwd,
    sessionFile: sessionPath,
    artifactDir,
    sentinelFile,
    activityFile,
    mode: resumeMode,
    interactive: resumeBehavior.interactive,
    autoExit: resumeBehavior.autoExit,
    closeOnDone: deps.config.behavior.closeOnDone,
    persistent: resumeBehavior.persistent,
    idleReminder: INITIAL_IDLE_REMINDER,
    notify: false,
    plans: [plan],
    planIndex: 0,
    attemptedModels: [plan.model],
    lifecycle: createLifecycle(Date.now()),
    abortController: new AbortController(),
    launchOptionsSnapshot: { name, task: input.message ?? "" },
  };

  deps.runtime.runningSubagents.set(runId, running);
  deps.runtime.onWidgetChange?.();

  const driver = getHarnessDriver("pi");
  void monitorOrdinaryRun(
    deps,
    running,
    null,
    "pi",
    driver.extractResult?.bind(driver),
    deps.agentDir ?? resolveAgentConfigDir(),
  );

  return {
    id: runId,
    name,
    sessionFile: sessionPath,
    rexSessionId: launched.sessionId,
    blockId: launched.blockId,
  };
}
