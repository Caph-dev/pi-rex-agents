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
type ModelChoice = { model: string; source: ModelSource; taskCategory?: TaskCategory };

function resolveCategoryModel(options: {
  category: TaskCategory;
  source: ModelSource;
  modelConfig: ModelConfig;
  parentModel?: string;
  authMap: ReadonlyMap<string, CatalogModelEntry>;
}): ModelChoice {
  const configured = options.modelConfig.tasks[options.category] ?? [];
  if (configured.length === 0) {
    if (!options.parentModel) throw new Error(NO_MODEL_ERROR);
    return { model: options.parentModel, source: "parent", taskCategory: options.category };
  }
  const model = options.authMap.size ? configured.find((id) => options.authMap.has(id)) : configured[0];
  if (!model) {
    throw new Error(
      `Configured models for task:${options.category} (${configured.join(", ")}) are not authenticated in the current registry.`,
    );
  }
  const source = options.source === "explicit" ? "task-category" : options.source;
  return { model, source, taskCategory: options.category };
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
}): [RuntimeAttemptPlan] {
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
  } = options;

  const authMap = new Map(authenticatedModels?.map((entry) => [entry.fullId, entry]));
  const categoryOptions = { modelConfig, parentModel, authMap };
  const chooseModel = (spec: string, source: ModelSource): ModelChoice => {
    if (spec.includes(",")) throw new Error(`Expected a single model or task category, received "${spec}".`);
    const category = parseTaskCategorySpec(spec);
    return category
      ? resolveCategoryModel({ ...categoryOptions, category, source })
      : { model: spec, source };
  };

  const explicit = explicitModel?.trim();
  const roleModel = agentModel?.trim();
  const configured = agentName ? modelConfig.agents[agentName]?.trim() : undefined;
  let chosen: ModelChoice;
  if (explicit) {
    chosen = chooseModel(explicit, "explicit");
  } else if (roleModel) {
    chosen = chooseModel(roleModel, "agent-frontmatter");
  } else if (configured) {
    chosen = chooseModel(configured, "config-agent");
  } else if (agentTask) {
    chosen = resolveCategoryModel({ ...categoryOptions, category: agentTask, source: "task-category" });
  } else if (parentModel) {
    chosen = { model: parentModel, source: "parent" };
  } else {
    throw new Error(NO_MODEL_ERROR);
  }

  const { model, source, taskCategory } = chosen;

  if (explicitThinking !== undefined && !isThinkingLevel(explicitThinking)) {
    throw new Error(`Invalid thinking level "${String(explicitThinking)}".`);
  }

  const parsedAgentThinking = agentThinking && isThinkingLevel(agentThinking) ? agentThinking : undefined;
  const taskDefaultThinking = taskCategory ? modelConfig.tasksThinking[taskCategory] : undefined;
  const baseThinking: ThinkingLevel =
    explicitThinking ?? taskDefaultThinking ?? parsedAgentThinking ?? parentThinking;

  return [{
    model,
    ...splitProviderModel(model),
    thinking: explicitThinking ?? clampThinkingForModel(baseThinking, authMap.get(model)),
    source,
    ...(taskCategory ? { taskCategory } : {}),
  }];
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
