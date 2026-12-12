import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { AgentDefinition, CatalogIssue } from "../core/catalog.ts";
import type { RexAgentsConfig, ThinkingLevel } from "../core/config.ts";
import { PI_MISSING_HINT } from "../core/host-text.ts";
import { resolvePiBin } from "../core/pi-command.ts";
import { resolveModelPlan, type CatalogModelEntry } from "../core/routing.ts";

export interface DoctorCheck {
  ok: boolean;
  text: string;
}

export function inspectParentPi(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): DoctorCheck {
  const explicit = env.PI_BIN?.trim();
  const requested = resolvePiBin(env, cwd);
  const resolved = resolveExecutable(requested, env.PATH ?? "");
  if (explicit) {
    return resolved
      ? { ok: true, text: `PI_BIN resolves at ${resolved}.` }
      : { ok: false, text: `PI_BIN ${requested} was not found or is not an executable file.\nFix PI_BIN or run: unset PI_BIN` };
  }
  return resolved
    ? { ok: true, text: `pi resolves at ${resolved}.` }
    : { ok: false, text: `pi was not found on PATH.\n${PI_MISSING_HINT}` };
}

export function inspectRoleModels({
  configError,
  models,
  roles = [],
  parentModel,
  parentThinking = "off",
  authenticatedModels,
}: {
  configError: string | null;
  models: RexAgentsConfig["models"];
  roles?: readonly Pick<AgentDefinition, "name" | "model" | "thinking">[];
  parentModel?: string;
  parentThinking?: ThinkingLevel;
  authenticatedModels: readonly CatalogModelEntry[] | null;
}): DoctorCheck {
  if (configError) return { ok: false, text: "Role models were not checked because the config file failed." };
  const known = authenticatedModels ? new Set(authenticatedModels.map((entry) => entry.fullId)) : null;
  const problems: string[] = [];
  const summary: string[] = [];
  const unusedNotes: string[] = [];
  const checkedRoles = new Set<string>();
  let needsCatalog = false;

  for (const role of roles) {
    checkedRoles.add(role.name);
    let plan: ReturnType<typeof resolveModelPlan>;
    try {
      plan = resolveModelPlan({
        agentName: role.name,
        agentModel: role.model,
        agentThinking: role.thinking,
        configModels: models,
        parentModel,
        parentThinking,
        authenticatedModels: authenticatedModels ?? undefined,
      });
    } catch {
      problems.push(`${role.name}: no configured model and no active parent model.`);
      continue;
    }
    const sourceLabel =
      plan.source === "agent-frontmatter"
        ? "frontmatter"
        : plan.source === "config-role"
          ? "config"
          : "parent";
    if (plan.source !== "parent") needsCatalog = true;
    if (known && plan.source !== "parent" && !known.has(plan.model)) {
      problems.push(`${role.name} effective model ${plan.model} (${sourceLabel}) is not in the authenticated catalog.`);
    } else {
      summary.push(`- ${role.name}: ${plan.model} [${plan.thinking}] (${sourceLabel})`);
    }
  }

  for (const [role, pref] of Object.entries(models)) {
    if (checkedRoles.has(role)) continue;
    const model = typeof pref === "string" ? pref : pref.model;
    const status = model && known && !known.has(model) ? ` (not in authenticated catalog)` : "";
    unusedNotes.push(`- ${role}: ${model ?? "thinking only"}${status}`);
  }

  if (needsCatalog && authenticatedModels === null) {
    return { ok: false, text: "The authenticated model catalog is unavailable." };
  }

  const parts: string[] = [];
  if (problems.length) parts.push(problems.join("\n"));
  else if (summary.length) parts.push(`Role models:\n${summary.join("\n")}`);
  else parts.push("No visible roles to check.");
  if (unusedNotes.length) parts.push(`Unused or hidden config models:\n${unusedNotes.join("\n")}`);

  return { ok: problems.length === 0, text: parts.join("\n") };
}

export function formatRexDoctorReport({
  rexStatusText,
  piText,
  configError,
  configWarnings = [],
  catalogIssues = [],
  modelText,
}: {
  rexStatusText: string;
  piText: string;
  configError: string | null;
  configWarnings?: readonly string[];
  catalogIssues?: readonly CatalogIssue[];
  modelText: string;
}): string {
  const sections = [
    rexStatusText,
    piText,
    configError ?? "Config parsed.",
    ...(configWarnings.length ? [`Config warnings:\n${configWarnings.map((w) => `- ${w}`).join("\n")}`] : []),
    ...(catalogIssues.length ? [`Role file issues:\n${catalogIssues.map((i) => `- ${i.error}`).join("\n")}`] : []),
    modelText,
  ];
  return sections.join("\n");
}

function resolveExecutable(requested: string, pathEnv: string): string | null {
  if (requested.includes("/") || requested.includes("\\")) {
    return canExecuteFile(requested) ? requested : null;
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, requested);
    if (canExecuteFile(candidate)) return candidate;
  }
  return null;
}

function canExecuteFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
