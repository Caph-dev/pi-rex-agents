import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { withFileLock } from "./lock.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export type PanePlacementMode = "grouped" | "tab" | "split";
export type PaneSplitDirection = "right" | "down";

export interface RoleModelPref {
  model?: string;
  thinking?: ThinkingLevel;
}

export interface RexAgentsConfig {
  status: { enabled: boolean };
  rex: { allowOutsideRex: boolean };
  panes: { mode: PanePlacementMode; direction: PaneSplitDirection; maxPerTab: number };
  behavior: { closeOnDone: boolean };
  spawning: { maxDepth: number };
  models: Record<string, string | RoleModelPref>;
  warnings: string[];
}

export interface LoadedRexConfig {
  path: string;
  mtimeMs: number | null;
  error: string | null;
  config: RexAgentsConfig;
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return THINKING_LEVELS.some((level) => level === value);
}

export function resolveAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR?.trim() || getAgentDir();
}

export function getRexAgentsConfigDir(agentDir = resolveAgentConfigDir()): string {
  return join(agentDir, "rex-agents");
}

export function getRexAgentsConfigPath(agentDir = resolveAgentConfigDir()): string {
  return join(getRexAgentsConfigDir(agentDir), "config.json");
}

export function getWorktreeRegistryPath(agentDir = resolveAgentConfigDir()): string {
  return join(getRexAgentsConfigDir(agentDir), "worktrees.json");
}

export function defaultRexAgentsConfig(): RexAgentsConfig {
  return {
    status: { enabled: true },
    rex: { allowOutsideRex: false },
    panes: { mode: "grouped", direction: "right", maxPerTab: 4 },
    behavior: { closeOnDone: true },
    spawning: { maxDepth: 2 },
    models: {},
    warnings: [],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isModel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseRexAgentsConfig(raw: unknown, source = "config.json"): RexAgentsConfig {
  const config = defaultRexAgentsConfig();
  const invalid = (field: string, expected: string): never => {
    throw new Error(`Invalid config in ${source}: ${field} must be ${expected}`);
  };
  const section = (value: unknown, path: string, keys?: readonly string[]): Record<string, unknown> => {
    if (!isObject(value)) return invalid(path || "root", "an object");
    if (keys) {
      for (const key of Object.keys(value)) {
        if (!keys.includes(key)) {
          config.warnings.push(`Unknown config key "${path ? `${path}.` : ""}${key}" in ${source}`);
        }
      }
    }
    return value;
  };
  const bool = (value: unknown, fallback: boolean, path: string): boolean => {
    if (value === undefined) return fallback;
    return typeof value === "boolean" ? value : invalid(path, "a boolean");
  };
  const positiveInt = (value: unknown, fallback: number, path: string): number => {
    if (value === undefined) return fallback;
    return typeof value === "number" && Number.isInteger(value) && value >= 1
      ? value : invalid(path, "an integer >= 1");
  };

  const root = section(raw, "", ["status", "rex", "panes", "behavior", "spawning", "models"]);
  const status = section(root.status === undefined ? {} : root.status, "status", ["enabled"]);
  const rex = section(root.rex === undefined ? {} : root.rex, "rex", ["allowOutsideRex"]);
  const panes = section(root.panes === undefined ? {} : root.panes, "panes", ["mode", "direction", "maxPerTab"]);
  const behavior = section(root.behavior === undefined ? {} : root.behavior, "behavior", ["closeOnDone"]);
  const spawning = section(root.spawning === undefined ? {} : root.spawning, "spawning", ["maxDepth"]);
  config.status.enabled = bool(status.enabled, config.status.enabled, "status.enabled");
  config.rex.allowOutsideRex = bool(rex.allowOutsideRex, config.rex.allowOutsideRex, "rex.allowOutsideRex");
  config.behavior.closeOnDone = bool(behavior.closeOnDone, config.behavior.closeOnDone, "behavior.closeOnDone");
  config.spawning.maxDepth = positiveInt(spawning.maxDepth, config.spawning.maxDepth, "spawning.maxDepth");
  config.panes.maxPerTab = positiveInt(panes.maxPerTab, config.panes.maxPerTab, "panes.maxPerTab");

  const { mode, direction } = panes;
  if (mode === "grouped" || mode === "tab" || mode === "split") config.panes.mode = mode;
  else if (mode !== undefined) invalid("panes.mode", '"grouped", "tab", or "split"');
  if (direction === "right" || direction === "down") config.panes.direction = direction;
  else if (direction !== undefined) invalid("panes.direction", '"right" or "down"');

  const models = section(root.models === undefined ? {} : root.models, "models");
  config.models = Object.fromEntries(Object.entries(models).map(([role, value]) => {
    const path = `models.${role}`;
    if (isModel(value)) return [role, value.trim()];
    if (!isObject(value)) return invalid(path, "a non-empty model string or an object");
    const { model, thinking } = section(value, path, ["model", "thinking"]);
    const pref: RoleModelPref = {};
    if (model !== undefined) pref.model = isModel(model) ? model.trim() : invalid(`${path}.model`, "a non-empty string");
    if (thinking !== undefined) pref.thinking = isThinkingLevel(thinking) ? thinking : invalid(`${path}.thinking`, "a valid thinking level");
    return [role, pref];
  }));
  return config;
}

function readRawConfig(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Malformed JSON in ${path}: ${(error as Error).message}`, { cause: error });
  }
}

export function loadRexAgentsConfig(options?: { agentDir?: string }): LoadedRexConfig {
  const path = getRexAgentsConfigPath(options?.agentDir);
  let mtimeMs: number | null = null;
  try {
    mtimeMs = statSync(path).mtimeMs;
    return { path, mtimeMs, error: null, config: parseRexAgentsConfig(readRawConfig(path), path) };
  } catch (error) {
    return {
      path,
      mtimeMs,
      error: (error as NodeJS.ErrnoException).code === "ENOENT" ? null : (error as Error).message,
      config: defaultRexAgentsConfig(),
    };
  }
}

function writeRawConfigAtomic(path: string, raw: Record<string, unknown>): { path: string; config: RexAgentsConfig } {
  const config = parseRexAgentsConfig(raw, path);
  const tmp = `${path}.tmp-${randomUUID()}`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { path, config };
}

export function writeRoleModelsConfig({ agentDir, models }: {
  agentDir?: string;
  models: RexAgentsConfig["models"];
}): { path: string; config: RexAgentsConfig } {
  const path = getRexAgentsConfigPath(agentDir);
  const existing = readRawConfig(path);
  if (!isObject(existing)) throw new Error(`Invalid config in ${path}: root must be an object`);
  return writeRawConfigAtomic(path, { ...existing, models });
}

export async function updateRoleModelsConfig({
  agentDir,
  expectedMtimeMs,
  updates,
}: {
  agentDir?: string;
  expectedMtimeMs?: number | null;
  updates: Record<string, string | null>;
}): Promise<{ path: string; config: RexAgentsConfig }> {
  const path = getRexAgentsConfigPath(agentDir);
  return withFileLock(`${path}.lock`, () => {
    const currentMtimeMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;
    if (expectedMtimeMs !== undefined && currentMtimeMs !== expectedMtimeMs) {
      throw new Error(
        `Config file ${path} changed on disk while /rex-init was open. Re-run /rex-init to avoid overwriting concurrent edits.`,
      );
    }
    const existing = readRawConfig(path);
    if (!isObject(existing)) throw new Error(`Invalid config in ${path}: root must be an object`);
    const existingModels = existing.models === undefined ? {} : existing.models;
    if (!isObject(existingModels)) throw new Error(`Invalid config in ${path}: models must be an object`);

    const nextModels: Record<string, unknown> = { ...existingModels };
    for (const [role, nextModel] of Object.entries(updates)) {
      const current = nextModels[role];
      if (nextModel === null) {
        if (isObject(current)) {
          const rest = { ...current };
          delete rest.model;
          if (Object.keys(rest).length > 0) nextModels[role] = rest;
          else delete nextModels[role];
        } else {
          delete nextModels[role];
        }
      } else if (isObject(current)) {
        nextModels[role] = { ...current, model: nextModel };
      } else {
        nextModels[role] = nextModel;
      }
    }
    return writeRawConfigAtomic(path, { ...existing, models: nextModels });
  });
}
