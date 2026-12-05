import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { RexAgentsConfig } from "../core/config.ts";
import { NEXT_STEP_PI_BIN, NEXT_STEP_UNSET_PI_BIN, appendNextStep } from "../core/host-text.ts";

export interface DoctorCheck {
  ok: boolean;
  text: string;
}

export function inspectParentPi(env: NodeJS.ProcessEnv = process.env): DoctorCheck {
  const requested = env.PI_BIN?.trim() || "pi";
  const resolved = resolveExecutable(requested, env.PATH ?? "");
  if (env.PI_BIN?.trim()) {
    return resolved
      ? { ok: true, text: `PI_BIN resolves at ${resolved}.` }
      : { ok: false, text: appendNextStep(`PI_BIN ${requested} was not found.`, NEXT_STEP_UNSET_PI_BIN) };
  }
  return resolved
    ? { ok: true, text: `pi resolves at ${resolved}.` }
    : { ok: false, text: appendNextStep("pi was not found on PATH.", NEXT_STEP_PI_BIN) };
}

export function inspectRoleModels({ configError, models, catalog }: {
  configError: string | null;
  models: RexAgentsConfig["models"];
  catalog: readonly string[] | null;
}): DoctorCheck {
  if (configError) return { ok: false, text: "Role models were not checked because the config file failed." };
  const known = new Set(catalog);
  const missing: string[] = [];
  let configured = false;
  for (const [role, pref] of Object.entries(models)) {
    const model = typeof pref === "string" ? pref : pref.model;
    if (!model) continue;
    configured = true;
    if (!known.has(model)) missing.push(`${role} model ${model} is not in the authenticated catalog.`);
  }
  if (!configured) return { ok: true, text: "No role models are configured." };
  if (catalog === null) return { ok: false, text: "The authenticated model catalog is unavailable." };
  if (missing.length) return { ok: false, text: missing.join("\n") };
  return { ok: true, text: "Configured role models are in the authenticated catalog." };
}

export function formatRexDoctorReport({ rexStatusText, piText, configError, modelText }: {
  rexStatusText: string;
  piText: string;
  configError: string | null;
  modelText: string;
}): string {
  return [rexStatusText, piText, configError ?? "Config parsed.", modelText].join("\n");
}

function resolveExecutable(requested: string, pathEnv: string): string | null {
  if (requested.includes("/") || requested.includes("\\")) {
    return canExecute(requested) ? requested : null;
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, requested);
    if (canExecute(candidate)) return candidate;
  }
  return null;
}

function canExecute(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
