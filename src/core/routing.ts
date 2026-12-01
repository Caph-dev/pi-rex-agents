import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  TASK_CATEGORIES,
  getOutcomeLedgerPath,
  resolveAgentConfigDir,
  type ModelConfig,
  type TaskCategory,
  type ThinkingLevel,
} from "./config.ts";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface CatalogModelEntry {
  provider: string;
  id: string;
  fullId: string;
  reasoning?: boolean;
  name?: string;
}

export interface RuntimeAttemptPlan {
  model: string;
  provider: string;
  modelId: string;
  thinking: ThinkingLevel;
  source: "explicit" | "task-category" | "agent-frontmatter" | "config-agent" | "parent";
  taskCategory?: TaskCategory;
}

export interface OutcomeLedgerEntry {
  ts: string;
  runId: string;
  name: string;
  agent?: string;
  model: string;
  thinking: ThinkingLevel;
  source: RuntimeAttemptPlan["source"];
  taskCategory?: TaskCategory;
  outcome: "completed" | "error" | "cancelled" | "help-request" | "launch-failed";
  durationMs: number;
  errorKind?: string;
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export function splitProviderModel(fullId: string): { provider: string; modelId: string } {
  const slash = fullId.indexOf("/");
  if (slash <= 0 || slash === fullId.length - 1) {
    return { provider: "", modelId: fullId };
  }
  return {
    provider: fullId.slice(0, slash),
    modelId: fullId.slice(slash + 1),
  };
}

export function clampThinkingForModel(
  thinking: ThinkingLevel,
  modelInfo: CatalogModelEntry | undefined,
): ThinkingLevel {
  if (!modelInfo) return thinking;
  if (modelInfo.reasoning === false) return "off";
  return thinking;
}

export function parseTaskCategorySpec(spec: string): TaskCategory | null {
  const trimmed = spec.trim();
  if (!trimmed.toLowerCase().startsWith("task:")) return null;
  const rawCat = trimmed.slice(5).trim().toLowerCase();
  if (!TASK_CATEGORIES.includes(rawCat as TaskCategory)) {
    throw new Error(
      `Unknown task model category "${rawCat}". Expected one of: ${TASK_CATEGORIES.join(", ")}.`,
    );
  }
  return rawCat as TaskCategory;
}

const NO_MODEL_ERROR =
  "Unable to determine a model for subagent (neither explicit, configured, nor parent model is set).";

type ModelSource = RuntimeAttemptPlan["source"];

type ModelChoice =
  | { kind: "category"; category: TaskCategory; source: ModelSource }
  | { kind: "ids"; ids: string[]; source: ModelSource };

function modelStringChoice(spec: string, source: ModelSource, allowFallbackList: boolean): ModelChoice {
  const trimmed = spec.trim();
  const category = parseTaskCategorySpec(trimmed);
  if (category) return { kind: "category", category, source };
  if (allowFallbackList && trimmed.includes(",")) {
    return {
      kind: "ids",
      ids: trimmed
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      source,
    };
  }
  return { kind: "ids", ids: [trimmed], source };
}

function resolveCategoryModels(options: {
  category: TaskCategory;
  source: ModelSource;
  modelConfig: ModelConfig;
  parentModel?: string;
  authMap: ReadonlyMap<string, CatalogModelEntry>;
  hasAuthCatalog: boolean;
}): { ids: string[]; source: ModelSource; taskCategory: TaskCategory } {
  const configured = options.modelConfig.tasks[options.category] ?? [];
  if (configured.length === 0) {
    if (!options.parentModel) throw new Error(NO_MODEL_ERROR);
    return { ids: [options.parentModel], source: "parent", taskCategory: options.category };
  }
  const ids = options.hasAuthCatalog ? configured.filter((id) => options.authMap.has(id)) : [...configured];
  if (ids.length === 0) {
    throw new Error(
      `Configured models for task:${options.category} (${configured.join(", ")}) are not authenticated in the current registry.`,
    );
  }
  const source = options.source === "explicit" ? "task-category" : options.source;
  return { ids, source, taskCategory: options.category };
}

export function resolveRuntimePlans(options: {
  explicitModel?: string;
  explicitThinking?: ThinkingLevel;
  agentName?: string;
  agentModel?: string;
  agentThinking?: string;
  agentTask?: TaskCategory;
  modelConfig: ModelConfig;
  parentModel?: string;
  parentThinking: ThinkingLevel;
  authenticatedModels?: readonly CatalogModelEntry[];
  isWorktree?: boolean;
}): RuntimeAttemptPlan[] {
  const {
    explicitModel,
    explicitThinking,
    agentName,
    agentModel,
    agentThinking,
    agentTask,
    modelConfig,
    parentModel,
    parentThinking,
    authenticatedModels,
    isWorktree = false,
  } = options;

  const authMap = new Map<string, CatalogModelEntry>();
  if (authenticatedModels) {
    for (const entry of authenticatedModels) {
      authMap.set(entry.fullId, entry);
    }
  }
  const hasAuthCatalog = authMap.size > 0;

  const resolveModelInfo = (fullId: string): CatalogModelEntry | undefined => {
    if (!hasAuthCatalog) return undefined;
    return authMap.get(fullId);
  };

  const categoryOptions = {
    modelConfig,
    parentModel,
    authMap,
    hasAuthCatalog,
  };

  let chosen: { ids: string[]; source: ModelSource; taskCategory?: TaskCategory } | undefined;

  if (explicitModel?.trim()) {
    const choice = modelStringChoice(explicitModel, "explicit", true);
    if (choice.kind === "ids" && isWorktree && choice.ids.length > 1) {
      throw new Error("Fallback model lists cannot be used with managed worktree launches.");
    }
    chosen =
      choice.kind === "category"
        ? resolveCategoryModels({ ...categoryOptions, category: choice.category, source: choice.source })
        : { ids: choice.ids, source: "explicit" };
  } else if (agentModel?.trim()) {
    const choice = modelStringChoice(agentModel, "agent-frontmatter", false);
    chosen =
      choice.kind === "category"
        ? resolveCategoryModels({ ...categoryOptions, category: choice.category, source: choice.source })
        : { ids: choice.ids, source: "agent-frontmatter" };
  } else if (agentName && modelConfig.agents[agentName]?.trim()) {
    const choice = modelStringChoice(modelConfig.agents[agentName], "config-agent", false);
    chosen =
      choice.kind === "category"
        ? resolveCategoryModels({ ...categoryOptions, category: choice.category, source: choice.source })
        : { ids: choice.ids, source: "config-agent" };
  } else if (agentTask) {
    chosen = resolveCategoryModels({ ...categoryOptions, category: agentTask, source: "task-category" });
  } else if (parentModel) {
    chosen = { ids: [parentModel], source: "parent" };
  }

  if (!chosen || chosen.ids.length === 0) {
    throw new Error(NO_MODEL_ERROR);
  }

  const rawCandidates = isWorktree ? chosen.ids.slice(0, 1) : chosen.ids;
  const source = chosen.source;
  const taskCategory = chosen.taskCategory;

  if (explicitThinking !== undefined && !isThinkingLevel(explicitThinking)) {
    throw new Error(`Invalid thinking level "${String(explicitThinking)}".`);
  }

  const parsedAgentThinking = agentThinking && isThinkingLevel(agentThinking) ? agentThinking : undefined;
  const taskDefaultThinking = taskCategory ? modelConfig.tasksThinking[taskCategory] : undefined;
  const baseThinking: ThinkingLevel =
    explicitThinking ?? taskDefaultThinking ?? parsedAgentThinking ?? parentThinking;

  return rawCandidates.map((modelId) => {
    const info = resolveModelInfo(modelId);
    const { provider, modelId: bareId } = splitProviderModel(modelId);
    const thinking =
      explicitThinking !== undefined ? explicitThinking : clampThinkingForModel(baseThinking, info);
    return {
      model: modelId,
      provider,
      modelId: bareId,
      thinking,
      source,
      ...(taskCategory ? { taskCategory } : {}),
    };
  });
}

export function appendOutcomeLedger(
  entry: OutcomeLedgerEntry,
  options?: { enabled?: boolean; agentDir?: string },
): void {
  if (options?.enabled === false) return;
  const ledgerPath = getOutcomeLedgerPath(options?.agentDir ?? resolveAgentConfigDir());
  try {
    mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // non-fatal ledger write
  }
}

export function getModelFamily(fullId: string): string {
  const { modelId } = splitProviderModel(fullId);
  const lower = modelId.toLowerCase();
  if (lower.includes("claude")) return "anthropic-claude";
  if (lower.includes("gpt") || lower.includes("o1") || lower.includes("o3") || lower.includes("o4") || lower.includes("codex")) {
    return "openai-gpt";
  }
  if (lower.includes("gemini")) return "google-gemini";
  if (lower.includes("grok")) return "xai-grok";
  if (lower.includes("deepseek")) return "deepseek";
  if (lower.includes("qwen")) return "qwen";
  if (lower.includes("glm") || lower.includes("zhipu")) return "glm";
  return splitProviderModel(fullId).provider || lower;
}
