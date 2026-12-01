import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PanePlacementMode = "grouped" | "tab" | "split";
export type PaneSplitDirection = "right" | "down";

export interface StatusConfig {
  enabled: boolean;
}

export interface RexSettingsConfig {
  allowOutsideRex: boolean;
  oscStatus: boolean;
  resumeWorktrees: boolean;
  useEventStream: boolean;
}

export interface PaneConfig {
  mode: PanePlacementMode;
  direction: PaneSplitDirection;
  maxPerTab: number;
}

export interface BehaviorConfig {
  closeOnDone: boolean;
  separateChildSessions: boolean;
}

export type TaskCategory = "coding" | "review" | "recon" | "qa" | "architecture" | "docs";

export const TASK_CATEGORIES: readonly TaskCategory[] = [
  "coding",
  "review",
  "recon",
  "qa",
  "architecture",
  "docs",
];

export function isTaskCategory(value: string): value is TaskCategory {
  return (TASK_CATEGORIES as readonly string[]).includes(value);
}

export interface ModelConfig {
  default?: string;
  agents: Record<string, string>;
  tasks: Partial<Record<TaskCategory, string[]>>;
  tasksThinking: Partial<Record<TaskCategory, ThinkingLevel>>;
  tasksMeta?: {
    generatedAt?: string;
    method?: string;
  };
}

export interface PersistentConfig {
  maxAgents: number;
  maxNotices: number;
  noticeMinIntervalMs: number;
}

export interface SpawningConfig {
  maxDepth: number;
}

export interface SupervisionConfig {
  pollIntervalMs: number;
  hangWarningMinutes: number;
}

export interface GuidelinesConfig {
  launchRoster: boolean;
}

export interface RexAgentsConfig {
  status: StatusConfig;
  rex: RexSettingsConfig;
  panes: PaneConfig;
  behavior: BehaviorConfig;
  models: ModelConfig;
  persistent: PersistentConfig;
  spawning: SpawningConfig;
  supervision: SupervisionConfig;
  guidelines: GuidelinesConfig;
  outcomeLedger: boolean;
  warnings: string[];
}

const VALID_THINKING = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

type FieldNode = "leaf" | "open" | { readonly [key: string]: FieldNode };

const TASK_FIELDS: FieldNode = {
  coding: "leaf",
  review: "leaf",
  recon: "leaf",
  qa: "leaf",
  architecture: "leaf",
  docs: "leaf",
};

const CONFIG_FIELDS: FieldNode = {
  status: { enabled: "leaf" },
  rex: {
    allowOutsideRex: "leaf",
    oscStatus: "leaf",
    resumeWorktrees: "leaf",
    useEventStream: "leaf",
  },
  panes: { mode: "leaf", direction: "leaf", maxPerTab: "leaf" },
  behavior: { closeOnDone: "leaf", separateChildSessions: "leaf" },
  models: {
    default: "leaf",
    agents: "open",
    tasks: TASK_FIELDS,
    tasksThinking: TASK_FIELDS,
    tasksMeta: { generatedAt: "leaf", method: "leaf" },
  },
  persistent: { maxAgents: "leaf", maxNotices: "leaf", noticeMinIntervalMs: "leaf" },
  spawning: { maxDepth: "leaf" },
  supervision: { pollIntervalMs: "leaf", hangWarningMinutes: "leaf" },
  guidelines: { launchRoster: "leaf" },
  outcomeLedger: "leaf",
};

export interface LoadedRexConfig {
  path: string;
  mtimeMs: number | null;
  error: string | null;
  config: RexAgentsConfig;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function editDistance(left: string, right: string): number {
  if (Math.abs(left.length - right.length) > 2) return 3;
  const width = right.length + 1;
  const row = new Array<number>(width);
  for (let col = 0; col < width; col += 1) row[col] = col;
  for (let i = 1; i <= left.length; i += 1) {
    let previous = row[0] ?? 0;
    row[0] = i;
    for (let col = 1; col < width; col += 1) {
      const current = row[col] ?? 0;
      const cost = left.charCodeAt(i - 1) === right.charCodeAt(col - 1) ? 0 : 1;
      const next = Math.min((row[col - 1] ?? 0) + 1, current + 1, previous + cost);
      previous = current;
      row[col] = next;
    }
  }
  return row[width - 1] ?? 3;
}

function suggestionFor(key: string, known: readonly string[]): string | null {
  let best = 3;
  const hits: string[] = [];
  for (const candidate of known) {
    const distance = editDistance(key, candidate);
    if (distance === 0 || distance > 2) continue;
    if (distance < best) {
      best = distance;
      hits.length = 0;
      hits.push(candidate);
    } else if (distance === best) {
      hits.push(candidate);
    }
  }
  if (hits.length === 0) return null;
  return hits.join('" or "');
}

function unknownKeyWarning(path: string, source: string, known: readonly string[]): string {
  const key = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1) : path;
  const suggestion = suggestionFor(key, known);
  const base = `Unknown config key "${path}" in ${source}`;
  return suggestion ? `${base} (did you mean "${suggestion}"?)` : base;
}

function collectUnknownKeys(
  value: unknown,
  schema: FieldNode,
  path: string,
  source: string,
  warnings: string[],
): void {
  if (schema === "leaf" || schema === "open" || !isPlainObject(value)) return;
  const known = Object.keys(schema);
  for (const key of Object.keys(value)) {
    const childPath = path ? `${path}.${key}` : key;
    const child = schema[key];
    if (!child) {
      warnings.push(unknownKeyWarning(childPath, source, known));
      continue;
    }
    collectUnknownKeys(value[key], child, childPath, source, warnings);
  }
}

function sameJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => sameJson(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => sameJson(left[key], right[key]));
  }
  return false;
}

function pruneValue(value: unknown, defaults: unknown): unknown {
  if (isPlainObject(value)) {
    const defaultsObj = isPlainObject(defaults) ? defaults : {};
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (!Object.prototype.hasOwnProperty.call(defaultsObj, key)) {
        out[key] = child;
        continue;
      }
      const pruned = pruneValue(child, defaultsObj[key]);
      if (pruned !== undefined) out[key] = pruned;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return sameJson(value, defaults) ? undefined : value;
}

function defaultConfigRaw(): Record<string, unknown> {
  const raw = { ...defaultRexAgentsConfig() } as Record<string, unknown>;
  delete raw.warnings;
  return raw;
}

function pruneConfigRaw(raw: Record<string, unknown>): Record<string, unknown> {
  const pruned = pruneValue(raw, defaultConfigRaw());
  return isPlainObject(pruned) ? pruned : {};
}

export function resolveAgentConfigDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) return override;
  try {
    return getAgentDir();
  } catch {
    return join(homedir(), ".pi", "agent");
  }
}

export function getRexAgentsConfigDir(agentDir = resolveAgentConfigDir()): string {
  return join(agentDir, "rex-agents");
}

export function getRexAgentsConfigPath(agentDir = resolveAgentConfigDir()): string {
  return join(getRexAgentsConfigDir(agentDir), "config.json");
}

export function getOutcomeLedgerPath(agentDir = resolveAgentConfigDir()): string {
  return join(getRexAgentsConfigDir(agentDir), "outcomes.jsonl");
}

export function getWorktreeRegistryPath(agentDir = resolveAgentConfigDir()): string {
  return join(getRexAgentsConfigDir(agentDir), "worktrees.json");
}

export function defaultRexAgentsConfig(): RexAgentsConfig {
  return {
    status: { enabled: true },
    rex: {
      allowOutsideRex: false,
      oscStatus: true,
      resumeWorktrees: true,
      useEventStream: true,
    },
    panes: {
      mode: "grouped",
      direction: "right",
      maxPerTab: 4,
    },
    behavior: {
      closeOnDone: true,
      separateChildSessions: false,
    },
    models: {
      agents: {},
      tasks: {},
      tasksThinking: {},
    },
    persistent: {
      maxAgents: 3,
      maxNotices: 50,
      noticeMinIntervalMs: 5_000,
    },
    spawning: {
      maxDepth: 3,
    },
    supervision: {
      pollIntervalMs: 1_500,
      hangWarningMinutes: 15,
    },
    guidelines: {
      launchRoster: true,
    },
    outcomeLedger: true,
    warnings: [],
  };
}

function formatConfigAtom(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

function appendConfigReference(lines: string[], value: unknown, path: string): void {
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0 && path) {
      lines.push(`- \`${path}\` is \`${formatConfigAtom(value)}\`.`);
      return;
    }
    for (const [key, child] of entries) {
      const childPath = path ? `${path}.${key}` : key;
      if (childPath === "warnings") continue;
      appendConfigReference(lines, child, childPath);
    }
    return;
  }
  if (!path || path === "warnings") return;
  lines.push(`- \`${path}\` is \`${formatConfigAtom(value)}\`.`);
}

export function renderConfigReference(config: RexAgentsConfig = defaultRexAgentsConfig()): string {
  const lines: string[] = [];
  appendConfigReference(lines, config, "");
  return lines.join("\n");
}

function assertBoolean(val: unknown, path: string): boolean {
  if (typeof val !== "boolean") throw new Error(`${path} must be a boolean`);
  return val;
}

function assertPositiveInt(val: unknown, path: string, min = 1): number {
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
    throw new Error(`${path} must be an integer >= ${min}`);
  }
  return val;
}

function parseModelsSection(
  rawModels: unknown,
  source: string,
  unknownCategory: "throw" | "skip" = "throw",
): ModelConfig {
  const models: ModelConfig = { agents: {}, tasks: {}, tasksThinking: {} };
  if (rawModels === undefined) return models;
  if (!isPlainObject(rawModels)) throw new Error(`Invalid config in ${source}: models must be an object`);

  if (rawModels.default !== undefined) {
    if (typeof rawModels.default !== "string" || !rawModels.default.trim()) {
      throw new Error(`Invalid config in ${source}: models.default must be a non-empty string`);
    }
    models.default = rawModels.default.trim();
  }

  if (rawModels.agents !== undefined) {
    if (!isPlainObject(rawModels.agents)) {
      throw new Error(`Invalid config in ${source}: models.agents must be an object`);
    }
    for (const [k, v] of Object.entries(rawModels.agents)) {
      if (typeof v !== "string" || !v.trim()) {
        throw new Error(`Invalid config in ${source}: models.agents.${k} must be a non-empty string`);
      }
      models.agents[k] = v.trim();
    }
  }

  if (rawModels.tasks !== undefined) {
    if (!isPlainObject(rawModels.tasks)) {
      throw new Error(`Invalid config in ${source}: models.tasks must be an object`);
    }
    for (const [cat, list] of Object.entries(rawModels.tasks)) {
      if (!TASK_CATEGORIES.includes(cat as TaskCategory)) {
        if (unknownCategory === "skip") continue;
        throw new Error(`Invalid config in ${source}: unknown task category models.tasks.${cat}`);
      }
      if (!Array.isArray(list) || list.some((item) => typeof item !== "string" || !item.trim())) {
        throw new Error(`Invalid config in ${source}: models.tasks.${cat} must be an array of strings`);
      }
      models.tasks[cat as TaskCategory] = list.map((item) => item.trim());
    }
  }

  if (rawModels.tasksThinking !== undefined) {
    if (!isPlainObject(rawModels.tasksThinking)) {
      throw new Error(`Invalid config in ${source}: models.tasksThinking must be an object`);
    }
    for (const [cat, level] of Object.entries(rawModels.tasksThinking)) {
      if (!TASK_CATEGORIES.includes(cat as TaskCategory)) {
        if (unknownCategory === "skip") continue;
        throw new Error(`Invalid config in ${source}: unknown task category models.tasksThinking.${cat}`);
      }
      if (typeof level !== "string" || !VALID_THINKING.has(level)) {
        throw new Error(`Invalid config in ${source}: models.tasksThinking.${cat} must be a valid thinking level`);
      }
      models.tasksThinking[cat as TaskCategory] = level as ThinkingLevel;
    }
  }

  if (isPlainObject(rawModels.tasksMeta)) {
    models.tasksMeta = {
      ...(typeof rawModels.tasksMeta.generatedAt === "string" ? { generatedAt: rawModels.tasksMeta.generatedAt } : {}),
      ...(typeof rawModels.tasksMeta.method === "string" ? { method: rawModels.tasksMeta.method } : {}),
    };
  }

  return models;
}

export function parseRexAgentsConfig(raw: unknown, source = "config.json"): RexAgentsConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid config in ${source}: root must be an object`);
  }

  const cfg = defaultRexAgentsConfig();
  collectUnknownKeys(raw, CONFIG_FIELDS, "", source, cfg.warnings);

  if (raw.status !== undefined) {
    if (!isPlainObject(raw.status)) throw new Error(`Invalid config in ${source}: status must be an object`);
    if (raw.status.enabled !== undefined) {
      cfg.status.enabled = assertBoolean(raw.status.enabled, "status.enabled");
    }
  }

  if (raw.rex !== undefined) {
    if (!isPlainObject(raw.rex)) throw new Error(`Invalid config in ${source}: rex must be an object`);
    if (raw.rex.allowOutsideRex !== undefined) {
      cfg.rex.allowOutsideRex = assertBoolean(raw.rex.allowOutsideRex, "rex.allowOutsideRex");
    }
    if (raw.rex.oscStatus !== undefined) {
      cfg.rex.oscStatus = assertBoolean(raw.rex.oscStatus, "rex.oscStatus");
    }
    if (raw.rex.resumeWorktrees !== undefined) {
      cfg.rex.resumeWorktrees = assertBoolean(raw.rex.resumeWorktrees, "rex.resumeWorktrees");
    }
    if (raw.rex.useEventStream !== undefined) {
      cfg.rex.useEventStream = assertBoolean(raw.rex.useEventStream, "rex.useEventStream");
    }
  }

  if (raw.panes !== undefined) {
    if (!isPlainObject(raw.panes)) throw new Error(`Invalid config in ${source}: panes must be an object`);
    if (raw.panes.mode !== undefined) {
      if (raw.panes.mode !== "grouped" && raw.panes.mode !== "tab" && raw.panes.mode !== "split") {
        throw new Error(`Invalid config in ${source}: panes.mode must be "grouped", "tab", or "split"`);
      }
      cfg.panes.mode = raw.panes.mode;
    }
    if (raw.panes.direction !== undefined) {
      if (raw.panes.direction !== "right" && raw.panes.direction !== "down") {
        throw new Error(`Invalid config in ${source}: panes.direction must be "right" or "down"`);
      }
      cfg.panes.direction = raw.panes.direction;
    }
    if (raw.panes.maxPerTab !== undefined) {
      cfg.panes.maxPerTab = assertPositiveInt(raw.panes.maxPerTab, "panes.maxPerTab", 1);
    }
  }

  if (raw.behavior !== undefined) {
    if (!isPlainObject(raw.behavior)) throw new Error(`Invalid config in ${source}: behavior must be an object`);
    if (raw.behavior.closeOnDone !== undefined) {
      cfg.behavior.closeOnDone = assertBoolean(raw.behavior.closeOnDone, "behavior.closeOnDone");
    }
    if (raw.behavior.separateChildSessions !== undefined) {
      cfg.behavior.separateChildSessions = assertBoolean(
        raw.behavior.separateChildSessions,
        "behavior.separateChildSessions",
      );
    }
  }

  cfg.models = parseModelsSection(raw.models, source, "skip");

  if (raw.persistent !== undefined) {
    if (!isPlainObject(raw.persistent)) throw new Error(`Invalid config in ${source}: persistent must be an object`);
    if (raw.persistent.maxAgents !== undefined) {
      cfg.persistent.maxAgents = assertPositiveInt(raw.persistent.maxAgents, "persistent.maxAgents", 1);
    }
    if (raw.persistent.maxNotices !== undefined) {
      cfg.persistent.maxNotices = assertPositiveInt(raw.persistent.maxNotices, "persistent.maxNotices", 0);
    }
    if (raw.persistent.noticeMinIntervalMs !== undefined) {
      cfg.persistent.noticeMinIntervalMs = assertPositiveInt(
        raw.persistent.noticeMinIntervalMs,
        "persistent.noticeMinIntervalMs",
        0,
      );
    }
  }

  if (raw.spawning !== undefined) {
    if (!isPlainObject(raw.spawning)) throw new Error(`Invalid config in ${source}: spawning must be an object`);
    if (raw.spawning.maxDepth !== undefined) {
      cfg.spawning.maxDepth = assertPositiveInt(raw.spawning.maxDepth, "spawning.maxDepth", 1);
    }
  }

  if (raw.supervision !== undefined) {
    if (!isPlainObject(raw.supervision)) throw new Error(`Invalid config in ${source}: supervision must be an object`);
    if (raw.supervision.pollIntervalMs !== undefined) {
      cfg.supervision.pollIntervalMs = assertPositiveInt(raw.supervision.pollIntervalMs, "supervision.pollIntervalMs", 200);
    }
    if (raw.supervision.hangWarningMinutes !== undefined) {
      cfg.supervision.hangWarningMinutes = assertPositiveInt(
        raw.supervision.hangWarningMinutes,
        "supervision.hangWarningMinutes",
        1,
      );
    }
  }

  if (raw.guidelines !== undefined) {
    if (!isPlainObject(raw.guidelines)) throw new Error(`Invalid config in ${source}: guidelines must be an object`);
    if (raw.guidelines.launchRoster !== undefined) {
      cfg.guidelines.launchRoster = assertBoolean(raw.guidelines.launchRoster, "guidelines.launchRoster");
    }
  }

  if (raw.outcomeLedger !== undefined) {
    cfg.outcomeLedger = assertBoolean(raw.outcomeLedger, "outcomeLedger");
  }

  return cfg;
}

function readUserConfigText(
  configPath: string,
  examplePath?: string,
): { text: string | null; source: string; mtimeMs: number | null; error: string | null } {
  try {
    const stat = statSync(configPath);
    return {
      text: readFileSync(configPath, "utf8"),
      source: configPath,
      mtimeMs: stat.mtimeMs,
      error: null,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      const message = error instanceof Error ? error.message : String(error);
      return { text: null, source: configPath, mtimeMs: null, error: `Cannot read ${configPath}: ${message}` };
    }
  }

  if (!examplePath) return { text: null, source: configPath, mtimeMs: null, error: null };
  try {
    return {
      text: readFileSync(examplePath, "utf8"),
      source: examplePath,
      mtimeMs: null,
      error: null,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { text: null, source: configPath, mtimeMs: null, error: null };
    const message = error instanceof Error ? error.message : String(error);
    return { text: null, source: examplePath, mtimeMs: null, error: `Cannot read ${examplePath}: ${message}` };
  }
}

export function loadRexAgentsConfig(options?: {
  agentDir?: string;
  examplePath?: string;
}): LoadedRexConfig {
  const agentDir = options?.agentDir ?? resolveAgentConfigDir();
  const configPath = getRexAgentsConfigPath(agentDir);
  const read = readUserConfigText(configPath, options?.examplePath);
  if (read.error || read.text === null) {
    return {
      path: configPath,
      mtimeMs: read.mtimeMs,
      error: read.error,
      config: defaultRexAgentsConfig(),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      path: configPath,
      mtimeMs: read.mtimeMs,
      error: `Malformed JSON in ${read.source}: ${detail}`,
      config: defaultRexAgentsConfig(),
    };
  }

  try {
    return {
      path: configPath,
      mtimeMs: read.mtimeMs,
      error: null,
      config: parseRexAgentsConfig(parsed, read.source),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorText = message.includes(read.source) ? message : `Invalid config in ${read.source}: ${message}`;
    return {
      path: configPath,
      mtimeMs: read.mtimeMs,
      error: errorText,
      config: defaultRexAgentsConfig(),
    };
  }
}

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function readRawConfigSnapshot(configPath: string): {
  exists: boolean;
  raw: Record<string, unknown>;
  digest: string | null;
} {
  try {
    const text = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      throw new Error(`${configPath} root must be a JSON object`);
    }
    return { exists: true, raw: parsed, digest: hashText(text) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, raw: {}, digest: null };
    }
    throw error;
  }
}

export function writeConfigAtomically(
  configPath: string,
  expectedDigest: string | null,
  nextRaw: Record<string, unknown>,
): void {
  const current = readRawConfigSnapshot(configPath);
  if (current.digest !== expectedDigest) {
    throw new Error(`Configuration file ${configPath} changed concurrently; aborting write.`);
  }
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(nextRaw, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, configPath);
}

export interface HerdrImportPayload {
  sourcePath: string;
  models: Partial<ModelConfig>;
  panes?: Partial<PaneConfig>;
  persistent?: Partial<PersistentConfig>;
  supervision?: Partial<SupervisionConfig>;
  status?: Partial<StatusConfig>;
}

/** Read portable settings from `$PI_CODING_AGENT_DIR/herdr-agents/config.json` without modifying it. */
export function readHerdrImportableConfig(agentDir = resolveAgentConfigDir()): HerdrImportPayload | null {
  const herdrPath = join(agentDir, "herdr-agents", "config.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(herdrPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `Failed to read ${herdrPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid JSON object in ${herdrPath}`);
  }

  const importedModels = parseModelsSection(raw.models, herdrPath);
  const payload: HerdrImportPayload = {
    sourcePath: herdrPath,
    models: {
      ...(importedModels.default ? { default: importedModels.default } : {}),
      agents: importedModels.agents,
      tasks: importedModels.tasks,
      tasksThinking: importedModels.tasksThinking,
      ...(importedModels.tasksMeta ? { tasksMeta: importedModels.tasksMeta } : {}),
    },
  };

  if (isPlainObject(raw.panes)) {
    const panes: Partial<PaneConfig> = {};
    if (raw.panes.mode === "grouped" || raw.panes.mode === "tab" || raw.panes.mode === "split") {
      panes.mode = raw.panes.mode;
    }
    if (raw.panes.direction === "right" || raw.panes.direction === "down") {
      panes.direction = raw.panes.direction;
    }
    if (typeof raw.panes.maxPerTab === "number" && Number.isInteger(raw.panes.maxPerTab) && raw.panes.maxPerTab >= 1) {
      panes.maxPerTab = raw.panes.maxPerTab;
    }
    if (Object.keys(panes).length > 0) payload.panes = panes;
  }

  if (isPlainObject(raw.persistent) && typeof raw.persistent.maxAgents === "number" && raw.persistent.maxAgents >= 1) {
    payload.persistent = { maxAgents: Math.floor(raw.persistent.maxAgents) };
  }

  if (
    isPlainObject(raw.supervision) &&
    typeof raw.supervision.hangWarningMinutes === "number" &&
    raw.supervision.hangWarningMinutes >= 1
  ) {
    payload.supervision = { hangWarningMinutes: Math.floor(raw.supervision.hangWarningMinutes) };
  }

  if (isPlainObject(raw.status) && typeof raw.status.enabled === "boolean") {
    payload.status = { enabled: raw.status.enabled };
  }

  return payload;
}

export function writeTaskModelsConfig(options: {
  agentDir?: string;
  /** Callers may pass this. The write reads the current config file only. */
  examplePath?: string;
  tasks: Partial<Record<TaskCategory, string[]>>;
  tasksThinking?: Partial<Record<TaskCategory, ThinkingLevel>>;
  tasksMeta?: { generatedAt?: string; method?: string };
  patchSections?: {
    panes?: Partial<PaneConfig>;
    persistent?: Partial<PersistentConfig>;
    supervision?: Partial<SupervisionConfig>;
    status?: Partial<StatusConfig>;
    defaultModel?: string;
    agents?: Record<string, string>;
  };
}): { path: string; config: RexAgentsConfig } {
  const agentDir = options.agentDir ?? resolveAgentConfigDir();
  const configPath = getRexAgentsConfigPath(agentDir);
  const snapshot = readRawConfigSnapshot(configPath);
  const nextRaw: Record<string, unknown> = { ...snapshot.raw };

  const existingModels = isPlainObject(nextRaw.models) ? { ...nextRaw.models } : {};
  existingModels.tasks = options.tasks;
  if (options.tasksThinking !== undefined) {
    existingModels.tasksThinking = options.tasksThinking;
  }
  if (options.tasksMeta !== undefined) {
    existingModels.tasksMeta = options.tasksMeta;
  }
  if (options.patchSections?.defaultModel !== undefined) {
    existingModels.default = options.patchSections.defaultModel;
  }
  if (options.patchSections?.agents !== undefined) {
    existingModels.agents = {
      ...(isPlainObject(existingModels.agents) ? existingModels.agents : {}),
      ...options.patchSections.agents,
    };
  }
  nextRaw.models = existingModels;

  if (options.patchSections?.panes) {
    nextRaw.panes = {
      ...(isPlainObject(nextRaw.panes) ? nextRaw.panes : defaultRexAgentsConfig().panes),
      ...options.patchSections.panes,
    };
  }
  if (options.patchSections?.persistent) {
    nextRaw.persistent = {
      ...(isPlainObject(nextRaw.persistent) ? nextRaw.persistent : defaultRexAgentsConfig().persistent),
      ...options.patchSections.persistent,
    };
  }
  if (options.patchSections?.supervision) {
    nextRaw.supervision = {
      ...(isPlainObject(nextRaw.supervision) ? nextRaw.supervision : defaultRexAgentsConfig().supervision),
      ...options.patchSections.supervision,
    };
  }
  if (options.patchSections?.status) {
    nextRaw.status = {
      ...(isPlainObject(nextRaw.status) ? nextRaw.status : defaultRexAgentsConfig().status),
      ...options.patchSections.status,
    };
  }

  const stored = pruneConfigRaw(nextRaw);
  const validated = parseRexAgentsConfig(stored, configPath);
  writeConfigAtomically(configPath, snapshot.digest, stored);
  return { path: configPath, config: validated };
}
