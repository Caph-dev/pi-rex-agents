import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
const KNOWN_TOP_KEYS = new Set([
  "status",
  "rex",
  "panes",
  "behavior",
  "models",
  "persistent",
  "spawning",
  "supervision",
  "guidelines",
  "outcomeLedger",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function parseModelsSection(rawModels: unknown, source: string): ModelConfig {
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
  for (const key of Object.keys(raw)) {
    if (!KNOWN_TOP_KEYS.has(key)) {
      cfg.warnings.push(`Unknown config key "${key}" in ${source}`);
    }
  }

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

  cfg.models = parseModelsSection(raw.models, source);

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

export function loadRexAgentsConfig(options?: {
  agentDir?: string;
  examplePath?: string;
}): RexAgentsConfig {
  const agentDir = options?.agentDir ?? resolveAgentConfigDir();
  const configPath = getRexAgentsConfigPath(agentDir);
  let text: string;
  let source = configPath;

  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    if (!options?.examplePath) {
      return defaultRexAgentsConfig();
    }
    try {
      source = options.examplePath;
      text = readFileSync(options.examplePath, "utf8");
    } catch (exampleError) {
      if ((exampleError as NodeJS.ErrnoException).code === "ENOENT") {
        return defaultRexAgentsConfig();
      }
      throw exampleError;
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Malformed JSON in ${source}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return parseRexAgentsConfig(parsed, source);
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
  let baseRaw: Record<string, unknown> = snapshot.raw;
  if (!snapshot.exists && options.examplePath) {
    try {
      const ex = JSON.parse(readFileSync(options.examplePath, "utf8"));
      if (isPlainObject(ex)) baseRaw = ex;
    } catch {
      // use empty base
    }
  }

  const nextRaw: Record<string, unknown> = { ...baseRaw };
  if (!isPlainObject(nextRaw.status)) nextRaw.status = { enabled: true };
  if (!isPlainObject(nextRaw.rex)) {
    nextRaw.rex = defaultRexAgentsConfig().rex;
  }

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

  const validated = parseRexAgentsConfig(nextRaw, configPath);
  writeConfigAtomically(configPath, snapshot.digest, nextRaw);
  return { path: configPath, config: validated };
}
