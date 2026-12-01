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
  source: "explicit" | "task-category" | "agent-frontmatter" | "config-agent" | "config-default" | "parent";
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

export function resolveRuntimePlans(options: {
  explicitModel?: string;
  explicitThinking?: ThinkingLevel;
  agentName?: string;
  agentModel?: string;
  agentThinking?: string;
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
    modelConfig,
    parentModel,
    parentThinking,
    authenticatedModels,
    isWorktree = false,
  } = options;

  const authMap = new Map<string, CatalogModelEntry>();
  if (authenticatedModels) {
    for (const m of authenticatedModels) {
      authMap.set(m.fullId, m);
    }
  }

  const resolveModelInfo = (fullId: string): CatalogModelEntry | undefined => {
    if (authMap.size === 0) return undefined;
    return authMap.get(fullId);
  };

  let rawCandidates: string[] = [];
  let source: RuntimeAttemptPlan["source"] = "parent";
  let taskCategory: TaskCategory | undefined;

  if (explicitModel && explicitModel.trim()) {
    const trimmed = explicitModel.trim();
    const cat = parseTaskCategorySpec(trimmed);
    if (cat) {
      taskCategory = cat;
      source = "task-category";
      const configured = modelConfig.tasks[cat] ?? [];
      if (configured.length === 0) {
        throw new Error(
          `No models configured for task:${cat}. Run /rex-init or set models.tasks.${cat} in config.json.`,
        );
      }
      rawCandidates = authenticatedModels
        ? configured.filter((id) => authMap.has(id))
        : [...configured];
      if (rawCandidates.length === 0) {
        throw new Error(
          `Configured models for task:${cat} (${configured.join(", ")}) are not authenticated in the current registry.`,
        );
      }
    } else if (trimmed.includes(",")) {
      if (isWorktree) {
        throw new Error("Fallback model lists cannot be used with managed worktree launches.");
      }
      source = "explicit";
      rawCandidates = trimmed
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
    } else {
      source = "explicit";
      rawCandidates = [trimmed];
    }
  } else if (agentModel && agentModel.trim()) {
    source = "agent-frontmatter";
    rawCandidates = [agentModel.trim()];
  } else if (agentName && modelConfig.agents[agentName]) {
    source = "config-agent";
    rawCandidates = [modelConfig.agents[agentName]];
  } else if (modelConfig.default) {
    source = "config-default";
    rawCandidates = [modelConfig.default];
  } else if (parentModel) {
    source = "parent";
    rawCandidates = [parentModel];
  }

  if (rawCandidates.length === 0) {
    throw new Error("Unable to determine a model for subagent (neither explicit, configured, nor parent model is set).");
  }

  if (isWorktree) {
    rawCandidates = [rawCandidates[0]];
  }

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
