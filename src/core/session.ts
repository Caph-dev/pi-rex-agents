import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { SubagentSessionMode } from "./catalog.ts";

export interface PiToolPolicy {
  version: 1;
  owner: "pi-rex-agents";
  tools: string | null;
  denyTools: string[];
  spawningDenied: boolean;
  worktree: boolean;
  agent?: string;
}

export function getLaunchPolicyPath(sessionFile: string): string {
  return `${sessionFile}.policy.json`;
}

export function writeLaunchPolicy(sessionFile: string, policy: Omit<PiToolPolicy, "version" | "owner">): string {
  const policyPath = getLaunchPolicyPath(sessionFile);
  mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });
  const payload: PiToolPolicy = {
    version: 1,
    owner: "pi-rex-agents",
    tools: policy.tools,
    denyTools: [...policy.denyTools],
    spawningDenied: policy.spawningDenied,
    worktree: policy.worktree,
    ...(policy.agent ? { agent: policy.agent } : {}),
  };
  writeFileSync(policyPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return policyPath;
}

export function readLaunchPolicy(sessionFile: string): PiToolPolicy {
  const policyPath = getLaunchPolicyPath(sessionFile);
  if (!existsSync(policyPath)) {
    throw new Error(
      `Missing launch policy sidecar (${policyPath}). Resume fails closed when original tool restrictions cannot be verified.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(policyPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Malformed launch policy sidecar (${policyPath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid launch policy sidecar (${policyPath})`);
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== 1 || rec.owner !== "pi-rex-agents") {
    throw new Error(`Unsupported launch policy owner or version in ${policyPath}`);
  }
  if (rec.tools !== null && typeof rec.tools !== "string") {
    throw new Error(`Invalid tools field in ${policyPath}`);
  }
  if (!Array.isArray(rec.denyTools) || rec.denyTools.some((t) => typeof t !== "string")) {
    throw new Error(`Invalid denyTools field in ${policyPath}`);
  }
  if (typeof rec.spawningDenied !== "boolean" || typeof rec.worktree !== "boolean") {
    throw new Error(`Invalid flags in ${policyPath}`);
  }
  return {
    version: 1,
    owner: "pi-rex-agents",
    tools: rec.tools,
    denyTools: [...rec.denyTools],
    spawningDenied: rec.spawningDenied,
    worktree: rec.worktree,
    ...(typeof rec.agent === "string" ? { agent: rec.agent } : {}),
  };
}

export function allocateChildSessionFile(options: {
  parentSessionDir?: string;
  separateChildSessions: boolean;
  id: string;
}): string {
  const baseDir = options.parentSessionDir || join(tmpdir(), "pi-rex-agents-sessions");
  const targetDir = options.separateChildSessions ? join(baseDir, "rex-agents") : baseDir;
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(targetDir, `${stamp}_${options.id}_${randomUUID().slice(0, 8)}.jsonl`);
}

export function seedChildSessionFile(options: {
  childSessionFile: string;
  sessionMode: SubagentSessionMode;
  parentSessionFile?: string;
  cwd: string;
}): void {
  mkdirSync(dirname(options.childSessionFile), { recursive: true, mode: 0o700 });

  if (options.sessionMode === "fork" && options.parentSessionFile && existsSync(options.parentSessionFile)) {
    const rawLines = readFileSync(options.parentSessionFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    if (rawLines.length > 0) {
      const header = JSON.parse(rawLines[0]) as Record<string, unknown>;
      const nextHeader: Record<string, unknown> = {
        ...header,
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        cwd: options.cwd,
        parentSession: options.parentSessionFile,
      };
      const out = [JSON.stringify(nextHeader), ...rawLines.slice(1)].join("\n") + "\n";
      writeFileSync(options.childSessionFile, out, { mode: 0o600 });
      return;
    }
    copyFileSync(options.parentSessionFile, options.childSessionFile);
    return;
  }

  if (options.sessionMode === "lineage-only") {
    const header: Record<string, unknown> = {
      type: "session",
      version: 3,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      cwd: options.cwd,
      ...(options.parentSessionFile ? { parentSession: options.parentSessionFile } : {}),
    };
    writeFileSync(options.childSessionFile, `${JSON.stringify(header)}\n`, { mode: 0o600 });
  }
}

export function defaultAgentDir(): string {
  return join(homedir(), ".pi", "agent");
}

export function defaultSessionDir(cwd: string, agentDir = defaultAgentDir()): string {
  const resolvedCwd = realpathSync(resolve(cwd));
  const resolvedAgentDir = resolve(agentDir);
  const encoded = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolvedAgentDir, "sessions", encoded);
}

export interface WorktreePiSessionFile {
  id: string;
  file: string;
}

function entryId(used: Set<string>): string {
  for (let i = 0; i < 100; i++) {
    const id = randomBytes(4).toString("hex");
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
  const id = randomUUID();
  used.add(id);
  return id;
}

function lastTreeId(lines: readonly string[], used: Set<string>): string | null {
  let parentId: string | null = null;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as { type?: string; id?: string };
      if (typeof entry.id === "string") used.add(entry.id);
      if (entry.type !== "session" && typeof entry.id === "string") parentId = entry.id;
    } catch {
      continue;
    }
  }
  return parentId;
}

export function writeWorktreePiSession(options: {
  cwd: string;
  provider: string;
  modelId: string;
  thinkingLevel: string;
  taskText: string;
  hintText?: string;
  sessionMode?: SubagentSessionMode;
  parentSessionFile?: string;
}): WorktreePiSessionFile {
  const id = randomUUID();
  const now = new Date().toISOString();
  const cwd = realpathSync(resolve(options.cwd));
  const dir = defaultSessionDir(cwd);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${now.replace(/[:.]/g, "-")}_${id}.jsonl`);

  let lines: string[] = [];
  const mode = options.sessionMode ?? "standalone";
  if (mode === "fork" && options.parentSessionFile && existsSync(options.parentSessionFile)) {
    const rawLines = readFileSync(options.parentSessionFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    if (rawLines.length > 0) {
      try {
        const header = JSON.parse(rawLines[0] ?? "") as Record<string, unknown>;
        lines = [
          JSON.stringify({
            ...header,
            id,
            timestamp: now,
            cwd,
            parentSession: options.parentSessionFile,
          }),
          ...rawLines.slice(1),
        ];
      } catch {
        lines = [];
      }
    }
  }
  if (lines.length === 0) {
    const header: Record<string, unknown> = {
      type: "session",
      version: 3,
      id,
      timestamp: now,
      cwd,
    };
    if (mode !== "standalone" && options.parentSessionFile) header.parentSession = options.parentSessionFile;
    lines = [JSON.stringify(header)];
  }

  const used = new Set<string>();
  let parentId = lastTreeId(lines, used);
  const append = (entry: Record<string, unknown>): void => {
    const nextId = entryId(used);
    lines.push(JSON.stringify({ ...entry, id: nextId, parentId, timestamp: now }));
    parentId = nextId;
  };
  append({ type: "model_change", provider: options.provider, modelId: options.modelId });
  append({ type: "thinking_level_change", thinkingLevel: options.thinkingLevel });
  if (options.taskText.length > 0) {
    append({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: options.taskText }],
        timestamp: Date.parse(now),
      },
    });
  }
  if (options.hintText && options.hintText.trim().length > 0) {
    append({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: options.hintText }],
        timestamp: Date.parse(now),
      },
    });
  }
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return { id, file };
}

export function appendSessionUserMessages(sessionFile: string, texts: readonly string[]): void {
  const now = new Date().toISOString();
  let lines: string[] = [];
  if (existsSync(sessionFile)) {
    lines = readFileSync(sessionFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
  }
  if (lines.length === 0) {
    lines.push(
      JSON.stringify({
        type: "session",
        version: 3,
        id: randomUUID(),
        timestamp: now,
      }),
    );
  }
  const used = new Set<string>();
  let parentId = lastTreeId(lines, used);
  let wrote = false;
  for (const text of texts) {
    if (!text.trim()) continue;
    const nextId = entryId(used);
    lines.push(
      JSON.stringify({
        type: "message",
        id: nextId,
        parentId,
        timestamp: now,
        message: {
          role: "user",
          content: [{ type: "text", text }],
          timestamp: Date.parse(now),
        },
      }),
    );
    parentId = nextId;
    wrote = true;
  }
  if (!wrote) return;
  mkdirSync(dirname(sessionFile), { recursive: true, mode: 0o700 });
  writeFileSync(sessionFile, `${lines.join("\n")}\n`, { mode: 0o600 });
}

export function getArtifactDir(options: {
  parentSessionDir?: string;
  parentSessionId?: string;
}): string {
  const base = options.parentSessionDir || join(tmpdir(), "pi-rex-agents-artifacts");
  const sessionKey = (options.parentSessionId || "ephemeral").replace(/[^A-Za-z0-9_.-]/g, "_");
  const dir = join(base, "artifacts", sessionKey);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function findLastAssistantMessage(sessionFile: string): string | null {
  if (!sessionFile || !existsSync(sessionFile)) return null;
  let content: string;
  try {
    content = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }
  const lines = content.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
      };
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      const msgContent = entry.message.content;
      if (typeof msgContent === "string" && msgContent.trim()) {
        return msgContent.trim();
      }
      if (Array.isArray(msgContent)) {
        const textParts: string[] = [];
        for (const part of msgContent) {
          if (
            part &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "text" &&
            typeof (part as { text?: unknown }).text === "string"
          ) {
            textParts.push((part as { text: string }).text);
          }
        }
        const joined = textParts.join("\n").trim();
        if (joined) return joined;
      }
      if (entry.message.stopReason === "error" && typeof entry.message.errorMessage === "string") {
        return `Error: ${entry.message.errorMessage}`;
      }
    } catch {
      // ignore partial trailing JSON line
    }
  }
  return null;
}

export function resolveArtifactFileName(name: string, suffix: string): string {
  const safe = basename(name)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${safe || "subagent"}-${ts}${suffix}`;
}
