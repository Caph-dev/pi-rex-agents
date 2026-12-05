import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TASK_CATEGORIES, isTaskCategory, resolveAgentConfigDir, type TaskCategory } from "./config.ts";
import { isAgentMode, type AgentMode } from "./mode.ts";

export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";
export type AgentSource = "project" | "global" | "bundled";

export interface AgentDefinition {
  name: string;
  description?: string;
  model?: string;
  task?: TaskCategory;
  thinking?: string;
  tools?: string;
  skills?: string;
  sessionMode?: SubagentSessionMode;
  systemPromptMode?: "append" | "replace";
  spawning?: boolean;
  denyTools?: string;
  mode?: AgentMode;
  cwd?: string;
  body?: string;
  disableModelInvocation: boolean;
  source: AgentSource;
  filePath: string;
}

export const PARENT_ORCHESTRATION_TOOLS: readonly string[] = [
  "rex_agent",
  "rex_agent_list",
  "rex_agent_resume",
  "rex_agent_stop",
  "rex_worktree_list",
  "rex_worktree_remove",
  "rex_agent_write_models",
];

const CORE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BUNDLED_AGENTS_DIR = join(CORE_DIR, "..", "..", "agents");

export class InvalidAgentFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAgentFileError";
  }
}

function parseBool(value: string): boolean | undefined {
  const lower = value.trim().toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "1") return true;
  if (lower === "false" || lower === "no" || lower === "0") return false;
  return undefined;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseAgentMarkdown(
  content: string,
  filePath: string,
  source: AgentSource,
): AgentDefinition | null {
  const normalized = content.replace(/\r\n/g, "\n");
  const stem = basename(filePath, ".md");
  let frontmatter: Record<string, string> = {};
  let body = normalized.trim();

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx !== -1) {
      const rawFm = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 4).replace(/^\n+/, "").trim();
      for (const line of rawFm.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const colon = trimmed.indexOf(":");
        if (colon === -1) continue;
        const key = trimmed.slice(0, colon).trim().toLowerCase();
        const val = stripQuotes(trimmed.slice(colon + 1));
        if (key) frontmatter[key] = val;
      }
    }
  }

  const name = frontmatter.name?.trim() || stem;
  if (!name) return null;

  const rawTask = frontmatter.task?.trim();
  let task: TaskCategory | undefined;
  if (rawTask) {
    if (!isTaskCategory(rawTask)) {
      throw new InvalidAgentFileError(
        `Unknown task category "${rawTask}" in ${filePath}. Expected one of: ${TASK_CATEGORIES.join(", ")}.`,
      );
    }
    task = rawTask;
  }

  const sessionModeRaw = frontmatter["session-mode"];
  const sessionMode: SubagentSessionMode | undefined =
    sessionModeRaw === "standalone" || sessionModeRaw === "lineage-only" || sessionModeRaw === "fork"
      ? sessionModeRaw
      : undefined;

  const spModeRaw = frontmatter["system-prompt-mode"];
  const systemPromptMode: "append" | "replace" | undefined =
    spModeRaw === "append" || spModeRaw === "replace" ? spModeRaw : undefined;

  const modeRaw = frontmatter.mode?.trim();
  let mode: AgentMode | undefined;
  if (modeRaw) {
    if (!isAgentMode(modeRaw)) {
      throw new InvalidAgentFileError(
        `Invalid mode "${modeRaw}" in ${filePath}. Expected task or interactive.`,
      );
    }
    mode = modeRaw;
  }

  return {
    name,
    ...(frontmatter.description ? { description: frontmatter.description } : {}),
    ...(frontmatter.model ? { model: frontmatter.model } : {}),
    ...(task ? { task } : {}),
    ...(frontmatter.thinking ? { thinking: frontmatter.thinking } : {}),
    ...(frontmatter.tools ? { tools: frontmatter.tools } : {}),
    ...(frontmatter.skills ? { skills: frontmatter.skills } : {}),
    ...(sessionMode ? { sessionMode } : {}),
    ...(systemPromptMode ? { systemPromptMode } : {}),
    ...(frontmatter.spawning !== undefined ? { spawning: parseBool(frontmatter.spawning) } : {}),
    ...(frontmatter["deny-tools"] ? { denyTools: frontmatter["deny-tools"] } : {}),
    ...(mode ? { mode } : {}),
    ...(frontmatter.cwd ? { cwd: frontmatter.cwd } : {}),
    ...(body ? { body } : {}),
    disableModelInvocation: parseBool(frontmatter["disable-model-invocation"] ?? "") ?? false,
    source,
    filePath,
  };
}

function readAgentDir(dir: string, source: AgentSource): AgentDefinition[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const results: AgentDefinition[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const fullPath = join(dir, entry.name);
    try {
      const content = readFileSync(fullPath, "utf8");
      const parsed = parseAgentMarkdown(content, fullPath, source);
      if (parsed) results.push(parsed);
    } catch (error) {
      if (error instanceof InvalidAgentFileError) throw error;
    }
  }
  return results;
}

export interface DiscoverCatalogOptions {
  cwd?: string;
  agentDir?: string;
  bundledDir?: string;
}

export function discoverAllAgents(options: DiscoverCatalogOptions = {}): AgentDefinition[] {
  const cwd = options.cwd ?? process.cwd();
  const agentDir = options.agentDir ?? resolveAgentConfigDir();
  const bundledDir = options.bundledDir ?? DEFAULT_BUNDLED_AGENTS_DIR;

  const layers: Array<{ dir: string; source: AgentSource }> = [
    { dir: join(cwd, ".pi", "agents"), source: "project" },
    { dir: join(agentDir, "agents"), source: "global" },
    { dir: bundledDir, source: "bundled" },
  ];

  const byName = new Map<string, AgentDefinition>();
  for (const layer of layers) {
    for (const def of readAgentDir(layer.dir, layer.source)) {
      if (!byName.has(def.name)) {
        byName.set(def.name, def);
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverVisibleAgents(options: DiscoverCatalogOptions = {}): AgentDefinition[] {
  return discoverAllAgents(options).filter((def) => !def.disableModelInvocation);
}

export function loadAgentDefinition(
  agentName: string,
  options: DiscoverCatalogOptions = {},
): AgentDefinition | null {
  const all = discoverAllAgents(options);
  return all.find((def) => def.name === agentName) ?? null;
}

export function resolveDenyTools(agentDefs: Pick<AgentDefinition, "spawning" | "denyTools"> | null | undefined): Set<string> {
  const denied = new Set<string>();
  if (!agentDefs) return denied;

  if (agentDefs.spawning === false) {
    for (const tool of PARENT_ORCHESTRATION_TOOLS) {
      denied.add(tool);
    }
  }

  if (agentDefs.denyTools) {
    for (const item of agentDefs.denyTools.split(",")) {
      const name = item.trim();
      if (name) denied.add(name);
    }
  }
  return denied;
}

export function resolveEffectiveSessionMode(options: {
  explicitFork?: boolean;
  agentDefs?: Pick<AgentDefinition, "sessionMode"> | null;
}): SubagentSessionMode {
  if (options.explicitFork === true) return "fork";
  if (options.explicitFork === false) return "standalone";
  return options.agentDefs?.sessionMode ?? "standalone";
}

