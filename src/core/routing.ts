import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isThinkingLevel, type RexAgentsConfig, type ThinkingLevel } from "./config.ts";

export interface CatalogModelEntry {
  provider: string;
  id: string;
  fullId: string;
  reasoning?: boolean;
  name?: string;
}

export interface ResolvedModelPlan {
  model: string;
  provider: string;
  modelId: string;
  thinking: ThinkingLevel;
  source: "explicit" | "agent-frontmatter" | "config-role" | "parent";
}

export function collectAvailableModels(
  ctx: Pick<ExtensionContext, "modelRegistry"> | undefined,
): CatalogModelEntry[] | null {
  try {
    const raw = ctx?.modelRegistry?.getAvailable?.();
    if (!raw) return null;
    return raw.map(({ provider, id, reasoning }) => ({
      provider,
      id,
      reasoning,
      fullId: `${provider}/${id}`,
    }));
  } catch {
    return null;
  }
}

function splitProviderModel(fullId: string): { provider: string; modelId: string } {
  const slash = fullId.indexOf("/");
  if (slash <= 0 || slash === fullId.length - 1) {
    return { provider: "", modelId: fullId };
  }
  return { provider: fullId.slice(0, slash), modelId: fullId.slice(slash + 1) };
}

export function clampThinkingForModel(
  thinking: ThinkingLevel,
  modelInfo: CatalogModelEntry | undefined,
): ThinkingLevel {
  return modelInfo?.reasoning === false ? "off" : thinking;
}

export function resolveModelPlan({
  explicitModel,
  explicitThinking,
  agentName,
  agentModel,
  agentThinking,
  configModels,
  parentModel,
  parentThinking,
  authenticatedModels,
}: {
  explicitModel?: string;
  explicitThinking?: ThinkingLevel;
  agentName?: string;
  agentModel?: string;
  agentThinking?: string;
  configModels: RexAgentsConfig["models"];
  parentModel?: string;
  parentThinking: ThinkingLevel;
  authenticatedModels?: readonly CatalogModelEntry[];
}): ResolvedModelPlan {
  const pref = agentName && Object.hasOwn(configModels, agentName) ? configModels[agentName] : undefined;
  const roleModel = typeof pref === "string" ? pref : pref?.model;
  const candidates: [string | undefined, ResolvedModelPlan["source"]][] = [
    [explicitModel, "explicit"],
    [agentModel, "agent-frontmatter"],
    [roleModel, "config-role"],
    [parentModel, "parent"],
  ];
  for (const [candidate, source] of candidates) {
    const model = candidate?.trim();
    if (!model) continue;
    if (explicitThinking !== undefined && !isThinkingLevel(explicitThinking)) {
      throw new Error(`Invalid thinking level "${String(explicitThinking)}".`);
    }
    const roleThinking = typeof pref === "string" ? undefined : pref?.thinking;
    const parsedAgentThinking = isThinkingLevel(agentThinking) ? agentThinking : undefined;
    const inheritedThinking = roleThinking ?? parsedAgentThinking ?? parentThinking;
    return {
      model,
      ...splitProviderModel(model),
      thinking: explicitThinking ?? clampThinkingForModel(
        inheritedThinking,
        authenticatedModels?.find((entry) => entry.fullId === model),
      ),
      source,
    };
  }
  throw new Error("Unable to determine a model for subagent: set an explicit, role, or parent model.");
}
