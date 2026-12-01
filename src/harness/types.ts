import type { AgentDefinition, SubagentSessionMode } from "../core/catalog.ts";
import type { CompletionResult } from "../core/completion.ts";
import type { AgentMode } from "../core/mode.ts";
import type { RuntimeAttemptPlan } from "../core/routing.ts";
import type { PiToolPolicy } from "../core/session.ts";
import type { ThinkingLevel } from "../core/config.ts";

export interface SubagentLaunchContext {
  id: string;
  name: string;
  task: string;
  agent?: string;
  agentDefs?: AgentDefinition | null;
  runtimePlan: RuntimeAttemptPlan;
  parentThinking: ThinkingLevel;
  artifactDir: string;
  sessionDir: string;
  subagentSessionFile: string;
  effectiveCwd: string;
  localAgentDir?: string;
  mode: AgentMode;
  effectiveAutoExit: boolean;
  effectiveInteractive: boolean;
  closeOnDone: boolean;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
  denySet: ReadonlySet<string>;
  spawningDenied: boolean;
  identity?: string | null;
  systemPromptMode?: "append" | "replace";
  roleBlock?: string;
  modeHint?: string;
  summaryInstruction?: string;
  childEntryPath: string;
  depth: number;
  persistent: boolean;
  notify: boolean;
  initialTaskId?: string;
  inboxFile?: string;
  outboxFile?: string;
  noticesFile?: string;
  acceptCommand?: string;
  toolsOverride?: string;
  skillsOverride?: string;
  resumeSessionId?: string;
  isWorktree: boolean;
  parentSessionFile?: string;
  sessionMode?: SubagentSessionMode;
}

export interface BuiltHarnessCommand {
  command: string;
  cli: string;
  sentinelFile: string;
  activityFile?: string;
  piToolPolicy?: Omit<PiToolPolicy, "version" | "owner">;
  scriptPreamble: string;
  sessionFile?: string;
}

export interface SubagentResultContext {
  id: string;
  name: string;
  sessionFile: string;
  completionResult: CompletionResult;
  readScreen: (lines?: number) => Promise<string>;
}

export interface HarnessResult {
  summary: string;
  sessionId?: string;
}

export interface HarnessDriver {
  readonly id: string;
  readonly name: string;
  readonly hasActivitySnapshots: boolean;
  readonly supportsTurnInterrupt: boolean;

  formatModel(plan: Pick<RuntimeAttemptPlan, "model" | "modelId" | "provider">): string;
  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand;
  extractResult?(context: SubagentResultContext): Promise<HarnessResult | null> | HarnessResult | null;
}
