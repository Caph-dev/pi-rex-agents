import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { TASK_CATEGORIES, getOutcomeLedgerPath, type TaskCategory } from "../core/config.ts";
import { NEXT_STEP_PI_BIN, NEXT_STEP_UNSET_PI_BIN, appendNextStep } from "../core/host-text.ts";
import { formatRexResumeTrustLua, getRexWorktreesDir } from "../rex/osc-resume.ts";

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

export function inspectCategoryModels(options: {
  configError: string | null;
  tasks: Partial<Record<TaskCategory, string[]>>;
  catalog: readonly string[] | null;
}): DoctorCheck {
  if (options.configError) {
    return { ok: true, text: "Category models were not checked because the config file failed." };
  }
  if (options.catalog === null) {
    return { ok: true, text: "No authenticated catalog is available, so category models were not checked." };
  }
  const missing: string[] = [];
  let configured = 0;
  const known = new Set(options.catalog);
  for (const category of TASK_CATEGORIES) {
    for (const model of options.tasks[category] ?? []) {
      configured += 1;
      if (!known.has(model)) {
        missing.push(`${category} model ${model} is not in the authenticated catalog.`);
      }
    }
  }
  if (configured === 0) return { ok: true, text: "No category models are configured." };
  if (missing.length === 0) {
    return { ok: true, text: "Configured category models are in the authenticated catalog." };
  }
  return { ok: false, text: missing.join("\n") };
}

export function inspectResumeRule(agentDir?: string): DoctorCheck {
  const lua = formatRexResumeTrustLua(agentDir);
  const expected = getRexWorktreesDir(agentDir);
  const commandOk = /command\s*=\s*\{\s*"pi"\s*,\s*"--session"\s*,\s*rex\.match\.uuid\s*\}/.test(lua);
  const hasFlags = /\bflags\s*=/.test(lua);
  const dirMatch = lua.match(/dir\s*=\s*("(?:\\.|[^"\\])*")/);
  let dir = "";
  if (dirMatch?.[1]) {
    try {
      const parsed = JSON.parse(dirMatch[1]) as unknown;
      dir = typeof parsed === "string" ? parsed : "";
    } catch {
      dir = "";
    }
  }
  if (commandOk && !hasFlags && dir === expected) {
    return { ok: true, text: `Resume rule is pi --session with no flags, and dir is ${expected}.` };
  }
  return { ok: false, text: `Resume rule is not a no-flags pi --session rule for ${expected}.` };
}

export function readOutcomeLedgerTail(agentDir: string, limit = 5): string[] | null {
  const ledgerPath = getOutcomeLedgerPath(agentDir);
  try {
    if (!existsSync(ledgerPath)) return null;
    const lines = readFileSync(ledgerPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    return lines.slice(-limit);
  } catch {
    return ["Outcome ledger could not be read."];
  }
}

export function formatRexDoctorReport(input: {
  rexBlockSet: boolean;
  piText: string;
  configError: string | null;
  modelText: string;
  resumeText: string;
  ledgerLines: readonly string[] | null;
}): string {
  const lines = [
    input.rexBlockSet ? "REX_BLOCK is set." : "REX_BLOCK is unset.",
    input.piText,
    input.configError ?? "Config parsed.",
    input.modelText,
    input.resumeText,
  ];
  if (input.ledgerLines) {
    lines.push(input.ledgerLines.length === 0 ? "Outcome ledger is empty." : "Outcome ledger:");
    lines.push(...input.ledgerLines);
  }
  return lines.join("\n");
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
