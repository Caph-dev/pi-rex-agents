import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BlockInspection } from "../rex/client.ts";
import type { SubagentSessionMode } from "./catalog.ts";
import { isPidAlive, readLockFileStrict, tryTakeoverStaleLock } from "./lock.ts";
import { isAgentMode, type AgentMode } from "./mode.ts";

export interface PiToolPolicy {
  version: 1;
  owner: "pi-rex-agents";
  tools: string | null;
  denyTools: string[];
  worktree: boolean;
  agent?: string;
  cwd?: string;
  mode?: AgentMode;
  disableModelInvocation?: boolean;
}

export interface SessionLockRecord {
  pid: number;
  token: string;
  runId: string;
  rexSessionId?: string;
  rexBlockId?: string;
}

export function getLaunchPolicyPath(sessionFile: string): string {
  return `${sessionFile}.policy.json`;
}

export function getSessionLockPath(sessionFile: string): string {
  return `${sessionFile}.active.lock`;
}

function parseSessionLock(raw: string): SessionLockRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SessionLockRecord>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.runId === "string"
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        runId: parsed.runId,
        ...(typeof parsed.rexSessionId === "string" ? { rexSessionId: parsed.rexSessionId } : {}),
        ...(typeof parsed.rexBlockId === "string" ? { rexBlockId: parsed.rexBlockId } : {}),
      };
    }
  } catch {
    // ignore malformed lock payload
  }
  return null;
}

export async function acquireSessionLock(options: {
  sessionFile: string;
  runId: string;
  inspectBlock?: (sessionId: string | undefined, blockId: string) => Promise<BlockInspection>;
}): Promise<{ lockPath: string; token: string }> {
  const { sessionFile, runId, inspectBlock } = options;
  const lockPath = getSessionLockPath(sessionFile);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, runId } satisfies SessionLockRecord);
  const deadline = Date.now() + 5_000;

  const assertReclaimable = async (raw: string): Promise<boolean> => {
    const existing = parseSessionLock(raw);
    if (!existing) {
      throw new Error(`Session ${sessionFile} has an unreadable active lock (${lockPath}).`);
    }
    if (existing.pid > 0 && isPidAlive(existing.pid)) {
      throw new Error(
        `Cannot use session ${sessionFile}: it is currently owned by an active run (${existing.runId}, pid ${existing.pid}).`,
      );
    }
    if (existing.rexBlockId) {
      if (!inspectBlock) {
        throw new Error(
          `Cannot resume ${sessionFile}: previous Rex block ${existing.rexBlockId} could not be inspected. Exit or focus that pane first.`,
        );
      }
      const insp = await inspectBlock(existing.rexSessionId, existing.rexBlockId);
      if (insp.kind === "present" && insp.alive) {
        throw new Error(
          `Cannot resume ${sessionFile}: the previous Pi process is still running in Rex block ${existing.rexBlockId}. Focus that pane or exit Pi first.`,
        );
      }
      if (insp.kind === "unavailable") {
        throw new Error(
          `Cannot resume ${sessionFile}: previous Rex block ${existing.rexBlockId} could not be inspected (${insp.error}).`,
        );
      }
    }
    return true;
  };

  for (;;) {
    try {
      writeFileSync(lockPath, payload, { flag: "wx", mode: 0o600 });
      return { lockPath, token };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const current = readLockFileStrict(lockPath);
    if (current.kind === "ok") {
      const existing = parseSessionLock(current.raw);
      if (!existing) {
        throw new Error(`Session ${sessionFile} has an unreadable active lock (${lockPath}).`);
      }
      if (existing.pid > 0 && isPidAlive(existing.pid)) {
        throw new Error(
          `Cannot use session ${sessionFile}: it is currently owned by an active run (${existing.runId}, pid ${existing.pid}).`,
        );
      }
      const takeover = await tryTakeoverStaleLock(lockPath, payload, assertReclaimable);
      if (takeover === "acquired") return { lockPath, token };
    }

    if (Date.now() >= deadline) {
      throw new Error(`Cannot acquire exclusive lock for session ${sessionFile}.`);
    }
    await sleep(25);
  }
}

export function updateSessionLock(
  sessionFile: string,
  token: string,
  patch: Partial<Pick<SessionLockRecord, "pid" | "rexSessionId" | "rexBlockId">>,
): void {
  const lockPath = getSessionLockPath(sessionFile);
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (error) {
    throw new Error(
      `Cannot update session lock (${lockPath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const current = parseSessionLock(raw);
  if (!current || current.token !== token) {
    throw new Error(`Cannot update session lock (${lockPath}): lock ownership changed or is malformed.`);
  }
  const next: SessionLockRecord = { ...current, ...patch };
  const tmp = `${lockPath}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    renameSync(tmp, lockPath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function releaseSessionLock(sessionFile: string, token: string): void {
  const lockPath = getSessionLockPath(sessionFile);
  try {
    const current = parseSessionLock(readFileSync(lockPath, "utf8"));
    if (current?.token === token) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // ignore
  }
}

export function writeLaunchPolicy(sessionFile: string, policy: Omit<PiToolPolicy, "version" | "owner">): string {
  const policyPath = getLaunchPolicyPath(sessionFile);
  mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });
  const payload: PiToolPolicy = {
    version: 1,
    owner: "pi-rex-agents",
    tools: policy.tools,
    denyTools: [...policy.denyTools],
    worktree: policy.worktree,
    ...(policy.agent ? { agent: policy.agent } : {}),
    ...(policy.cwd ? { cwd: policy.cwd } : {}),
    ...(policy.mode ? { mode: policy.mode } : {}),
    ...(policy.disableModelInvocation ? { disableModelInvocation: true } : {}),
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
  if (typeof rec.worktree !== "boolean") {
    throw new Error(`Invalid worktree flag in ${policyPath}`);
  }
  if (rec.cwd !== undefined && (typeof rec.cwd !== "string" || !rec.cwd.trim())) {
    throw new Error(`Invalid cwd field in ${policyPath}`);
  }
  if (rec.mode !== undefined && !isAgentMode(rec.mode)) {
    throw new Error(`Invalid mode field in ${policyPath}`);
  }
  if (rec.disableModelInvocation !== undefined && typeof rec.disableModelInvocation !== "boolean") {
    throw new Error(`Invalid disableModelInvocation field in ${policyPath}`);
  }
  return {
    version: 1,
    owner: "pi-rex-agents",
    tools: rec.tools,
    denyTools: [...rec.denyTools],
    worktree: rec.worktree,
    ...(typeof rec.agent === "string" ? { agent: rec.agent } : {}),
    ...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
    ...(isAgentMode(rec.mode) ? { mode: rec.mode } : {}),
    ...(rec.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
  };
}

export function readSessionHeader(sessionFile: string): Record<string, unknown> | null {
  if (!sessionFile || !existsSync(sessionFile)) return null;
  try {
    const firstLine = readFileSync(sessionFile, "utf8")
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0);
    if (!firstLine) return null;
    const parsed = JSON.parse(firstLine) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    return rec.type === "session" ? rec : null;
  } catch {
    return null;
  }
}

export function readSessionHeaderCwd(sessionFile: string): string | undefined {
  const header = readSessionHeader(sessionFile);
  return typeof header?.cwd === "string" && header.cwd.trim() ? header.cwd.trim() : undefined;
}

export function hasValidSessionHeader(sessionFile: string | undefined): boolean {
  return Boolean(sessionFile && readSessionHeader(sessionFile));
}

export function allocateChildSessionFile(options: {
  parentSessionDir?: string;
  id: string;
}): string {
  const targetDir = options.parentSessionDir || join(tmpdir(), "pi-rex-agents-sessions");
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

  if (options.sessionMode === "fork") {
    if (!options.parentSessionFile || !existsSync(options.parentSessionFile)) {
      throw new Error("Cannot fork subagent session: parent session transcript is unavailable.");
    }
    const rawLines = readFileSync(options.parentSessionFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    if (rawLines.length === 0) {
      throw new Error("Cannot fork subagent session: parent session transcript is empty.");
    }
    let header: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawLines[0]) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as Record<string, unknown>).type !== "session") {
        throw new Error("missing session header");
      }
      header = parsed as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `Cannot fork subagent session: parent session transcript has an invalid header (${error instanceof Error ? error.message : String(error)}).`,
        { cause: error },
      );
    }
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

export function findLastAssistantMessage(sessionFile: string, afterByteOffset = 0): string | null {
  if (!sessionFile || !existsSync(sessionFile)) return null;
  let content: string;
  try {
    const raw = readFileSync(sessionFile);
    if (afterByteOffset > 0) {
      if (raw.length <= afterByteOffset) return null;
      content = raw.subarray(afterByteOffset).toString("utf8");
    } else {
      content = raw.toString("utf8");
    }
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
