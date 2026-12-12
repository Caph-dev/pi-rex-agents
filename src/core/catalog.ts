import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentConfigDir } from "./config.ts";
import { isAgentMode, type AgentMode } from "./mode.ts";

export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";
export type AgentSource = "project" | "global" | "bundled";

export interface AgentDefinition {
  name: string;
  description?: string;
  model?: string;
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

export interface CatalogIssue {
  roleName?: string;
  filePath: string;
  source: AgentSource;
  error: string;
}

export const PARENT_ORCHESTRATION_TOOLS = ["rex_agent", "rex_agent_list", "rex_agent_stop", "rex_worktree_remove"] as const;

const CORE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BUNDLED_AGENTS_DIR = join(CORE_DIR, "..", "..", "agents");

export class InvalidAgentFileError extends Error {
  readonly roleName?: string;
  readonly filePath?: string;

  constructor(message: string, meta?: { roleName?: string; filePath?: string }) {
    super(message);
    this.name = "InvalidAgentFileError";
    this.roleName = meta?.roleName;
    this.filePath = meta?.filePath;
  }
}

function parseStrictBool(
  frontmatter: Record<string, string>,
  key: string,
  roleName: string,
  filePath: string,
): boolean | undefined {
  if (!Object.hasOwn(frontmatter, key)) return undefined;
  const raw = frontmatter[key];
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "1") return true;
  if (lower === "false" || lower === "no" || lower === "0") return false;
  throw new InvalidAgentFileError(
    `Invalid boolean "${raw}" for "${key}" in ${filePath}. Expected true or false.`,
    { roleName, filePath },
  );
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  return (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ? trimmed.slice(1, -1) : trimmed;
}

export function parseAgentMarkdown(
  content: string,
  filePath: string,
  source: AgentSource,
): AgentDefinition | null {
  const normalized = content.replace(/\r\n/g, "\n");
  const stem = basename(filePath, ".md");
  const frontmatter: Record<string, string> = Object.create(null);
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

  const sessionMode = frontmatter["session-mode"];
  const systemPromptMode = frontmatter["system-prompt-mode"];
  const { description, model, thinking, tools, skills, cwd } = frontmatter;
  const mode = frontmatter.mode?.trim();
  if (mode && !isAgentMode(mode)) {
    throw new InvalidAgentFileError(
      `Invalid mode "${mode}" in ${filePath}. Expected task or interactive.`,
      { roleName: name, filePath },
    );
  }
  const spawning = parseStrictBool(frontmatter, "spawning", name, filePath);
  const disableModelInvocation =
    parseStrictBool(frontmatter, "disable-model-invocation", name, filePath) ?? false;

  return {
    name, description, model, thinking, tools, skills, cwd, source, filePath,
    mode: isAgentMode(mode) ? mode : undefined,
    sessionMode: sessionMode === "standalone" || sessionMode === "lineage-only" || sessionMode === "fork" ? sessionMode : undefined,
    systemPromptMode: systemPromptMode === "append" || systemPromptMode === "replace" ? systemPromptMode : undefined,
    spawning,
    denyTools: frontmatter["deny-tools"],
    body: body || undefined,
    disableModelInvocation,
  };
}

function readAgentDir(
  dir: string,
  source: AgentSource,
): { agents: AgentDefinition[]; issues: CatalogIssue[] } {
  if (!existsSync(dir)) return { agents: [], issues: [] };
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    return {
      agents: [],
      issues: [{
        filePath: dir,
        source,
        error: `Failed to read agents directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      }],
    };
  }
  const agents: AgentDefinition[] = [];
  const issues: CatalogIssue[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const fullPath = join(dir, entry.name);
    try {
      const content = readFileSync(fullPath, "utf8");
      const parsed = parseAgentMarkdown(content, fullPath, source);
      if (parsed) agents.push(parsed);
    } catch (error) {
      if (error instanceof InvalidAgentFileError) {
        issues.push({ roleName: error.roleName ?? basename(fullPath, ".md"), filePath: fullPath, source, error: error.message });
      } else {
        issues.push({
          roleName: basename(fullPath, ".md"),
          filePath: fullPath,
          source,
          error: `Failed to read ${fullPath}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }
  return { agents, issues };
}

export interface DiscoverCatalogOptions {
  cwd?: string;
  agentDir?: string;
  bundledDir?: string;
}

export function inspectAgentCatalog(options: DiscoverCatalogOptions = {}): {
  agents: AgentDefinition[];
  issues: CatalogIssue[];
} {
  const cwd = options.cwd ?? process.cwd();
  const agentDir = options.agentDir ?? resolveAgentConfigDir();
  const bundledDir = options.bundledDir ?? DEFAULT_BUNDLED_AGENTS_DIR;

  const layers: Array<{ dir: string; source: AgentSource }> = [
    { dir: join(cwd, ".pi", "agents"), source: "project" },
    { dir: join(agentDir, "agents"), source: "global" },
    { dir: bundledDir, source: "bundled" },
  ];

  const byName = new Map<string, AgentDefinition>();
  const blockedNames = new Set<string>();
  const issues: CatalogIssue[] = [];
  for (const layer of layers) {
    const read = readAgentDir(layer.dir, layer.source);
    for (const issue of read.issues) {
      issues.push(issue);
      if (issue.roleName && !byName.has(issue.roleName)) {
        blockedNames.add(issue.roleName);
      }
    }
    for (const def of read.agents) {
      if (!byName.has(def.name) && !blockedNames.has(def.name)) {
        byName.set(def.name, def);
      }
    }
  }
  return {
    agents: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    issues,
  };
}

export function discoverAllAgents(options: DiscoverCatalogOptions = {}): AgentDefinition[] {
  return inspectAgentCatalog(options).agents;
}

export function discoverVisibleAgents(options: DiscoverCatalogOptions = {}): AgentDefinition[] {
  return discoverAllAgents(options).filter((def) => !def.disableModelInvocation);
}

export function loadAgentDefinition(
  agentName: string,
  options: DiscoverCatalogOptions = {},
): AgentDefinition | null {
  const { agents, issues } = inspectAgentCatalog(options);
  const found = agents.find((def) => def.name === agentName);
  if (found) return found;
  const issue = issues.find((item) => item.roleName === agentName);
  if (issue) throw new InvalidAgentFileError(issue.error, { roleName: issue.roleName, filePath: issue.filePath });
  return null;
}

export function resolveDenyTools(agentDefs: Pick<AgentDefinition, "spawning" | "denyTools"> | null | undefined): Set<string> {
  const denied = new Set<string>(agentDefs?.spawning === false ? PARENT_ORCHESTRATION_TOOLS : []);
  for (const item of agentDefs?.denyTools?.split(",") ?? []) {
    const name = item.trim();
    if (name) denied.add(name);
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
