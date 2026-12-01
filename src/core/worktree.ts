import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { getRexAgentsConfigDir, getWorktreeRegistryPath, resolveAgentConfigDir } from "./config.ts";
import { appendNextStep, shellQuote, slugifyName } from "./host-text.ts";

const execFileAsync = promisify(execFile);

export interface WorktreeSpec {
  branch: string;
  base?: string;
}

export interface ManagedWorktreeRecord {
  id: string;
  name: string;
  branch: string;
  baseSha: string;
  path: string;
  sourceCwd: string;
  principalCheckout: string;
  rexSessionId?: string;
  rexBlockId?: string;
  parentSessionId?: string;
  createdAt: string;
  status: "active" | "retained" | "cancelled" | "removed";
}

export type WorktreeCleanState = "clean" | "dirty" | "conflicted" | "unknown";

export interface WorktreeInspection {
  record: ManagedWorktreeRecord;
  exists: boolean;
  headSha?: string;
  commitsAhead?: number;
  changedFiles?: number;
  untrackedFiles?: number;
  cleanState: WorktreeCleanState;
  error?: string;
}

function isLaunchSettings(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "extensions") return false;
  const extensions = record.extensions;
  return Array.isArray(extensions) && extensions.length === 1 && typeof extensions[0] === "string" && extensions[0].length > 0;
}

async function dropLaunchSettingsIfAlone(repoPath: string): Promise<void> {
  if (!existsSync(repoPath)) return;
  let status: string;
  try {
    status = await git(["status", "--porcelain"], repoPath);
  } catch {
    return;
  }
  const lines = status.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length !== 1 || !lines[0]?.startsWith("?? ")) return;
  const rel = lines[0].slice(3);
  if (rel !== ".pi/" && rel !== ".pi/settings.json") return;
  const piDir = join(repoPath, ".pi");
  let names: string[];
  try {
    names = readdirSync(piDir);
  } catch {
    return;
  }
  if (names.length !== 1 || names[0] !== "settings.json") return;
  const settingsPath = join(piDir, "settings.json");
  if (!isLaunchSettings(readFileSync(settingsPath, "utf8"))) return;
  rmSync(piDir, { recursive: true, force: true });
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function pathContains(parentPath: string, childPath: string): boolean {
  const root = canonical(parentPath);
  const target = canonical(childPath);
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function readWorktreeRegistry(agentDir = resolveAgentConfigDir()): ManagedWorktreeRecord[] {
  const regPath = getWorktreeRegistryPath(agentDir);
  if (!existsSync(regPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(regPath, "utf8"));
    return Array.isArray(parsed) ? (parsed as ManagedWorktreeRecord[]) : [];
  } catch {
    return [];
  }
}

export function writeWorktreeRegistry(
  records: readonly ManagedWorktreeRecord[],
  agentDir = resolveAgentConfigDir(),
): void {
  const regPath = getWorktreeRegistryPath(agentDir);
  mkdirSync(dirname(regPath), { recursive: true, mode: 0o700 });
  const tmp = `${regPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, regPath);
}

export function upsertWorktreeRecord(
  record: ManagedWorktreeRecord,
  agentDir = resolveAgentConfigDir(),
): void {
  const current = readWorktreeRegistry(agentDir).filter((r) => r.id !== record.id);
  current.push(record);
  writeWorktreeRegistry(current, agentDir);
}

export async function resolvePrincipalCheckout(cwd: string): Promise<string> {
  const top = (await git(["rev-parse", "--show-toplevel"], cwd)).trim();
  const commonDirRaw = (await git(["rev-parse", "--git-common-dir"], cwd)).trim();
  const commonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(cwd, commonDirRaw);
  const principalFromCommon = dirname(canonical(commonDir));
  return basename(canonical(commonDir)) === ".git" ? principalFromCommon : canonical(top);
}

export async function createManagedWorktree(options: {
  id: string;
  name: string;
  sourceCwd: string;
  branch: string;
  base?: string;
  parentSessionId?: string;
  agentDir?: string;
  artifactDir?: string;
}): Promise<ManagedWorktreeRecord> {
  const agentDir = options.agentDir ?? resolveAgentConfigDir();
  const sourceCwd = canonical(options.sourceCwd);
  const principalCheckout = await resolvePrincipalCheckout(sourceCwd).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/i.test(message)) {
      throw new Error(
        appendNextStep(message, `cd /path/to/repository && /rex-worktree ${shellQuote(options.branch)}`),
        { cause: error },
      );
    }
    throw error;
  });
  const baseRef = options.base?.trim() || "HEAD";
  const baseSha = (await git(["rev-parse", "--verify", `${baseRef}^{commit}`], sourceCwd)).trim();

  // Check branch doesn't already exist
  let branchExists = false;
  try {
    await git(["show-ref", "--verify", "--quiet", `refs/heads/${options.branch}`], principalCheckout);
    branchExists = true;
  } catch {
    branchExists = false;
  }
  if (branchExists) {
    throw new Error(`Branch "${options.branch}" already exists. Choose a unique worktree branch name.`);
  }

  const repoName = slugifyName(basename(principalCheckout), "repo");
  const repoHash = createHash("sha256").update(principalCheckout).digest("hex").slice(0, 8);
  const branchSlug = slugifyName(options.branch, "wt");
  const wtRoot = join(getRexAgentsConfigDir(agentDir), "worktrees", `${repoName}-${repoHash}`);
  mkdirSync(wtRoot, { recursive: true, mode: 0o700 });

  let wtPath = join(wtRoot, branchSlug);
  if (existsSync(wtPath)) {
    wtPath = join(wtRoot, `${branchSlug}-${options.id.slice(0, 6)}`);
  }

  await git(["worktree", "add", "-b", options.branch, wtPath, baseSha], principalCheckout);

  const record: ManagedWorktreeRecord = {
    id: options.id,
    name: options.name,
    branch: options.branch,
    baseSha,
    path: canonical(wtPath),
    sourceCwd,
    principalCheckout,
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    createdAt: new Date().toISOString(),
    status: "active",
  };

  upsertWorktreeRecord(record, agentDir);

  if (options.artifactDir) {
    const manifestDir = join(options.artifactDir, "worktree-runs");
    mkdirSync(manifestDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(manifestDir, `${options.id}.json`), `${JSON.stringify(record, null, 2)}\n`, {
      mode: 0o600,
    });
  }

  return record;
}

export async function inspectWorktree(record: ManagedWorktreeRecord): Promise<WorktreeInspection> {
  if (!existsSync(record.path)) {
    return {
      record,
      exists: false,
      cleanState: "unknown",
      error: "Worktree directory does not exist on disk",
    };
  }

  try {
    const headSha = (await git(["rev-parse", "HEAD"], record.path)).trim();
    const aheadRaw = (await git(["rev-list", "--count", `${record.baseSha}..HEAD`], record.path)).trim();
    const commitsAhead = Number.parseInt(aheadRaw, 10);
    const statusRaw = await git(["status", "--porcelain"], record.path);
    const lines = statusRaw.split(/\r?\n/).filter((line) => line.length > 0);
    let conflicted = 0;
    let untracked = 0;
    let changed = 0;
    for (const line of lines) {
      const code = line.slice(0, 2);
      if (code === "??") untracked += 1;
      else if (code.includes("U") || code === "AA" || code === "DD") conflicted += 1;
      else changed += 1;
    }

    const cleanState: WorktreeCleanState =
      conflicted > 0 ? "conflicted" : changed > 0 || untracked > 0 ? "dirty" : "clean";

    return {
      record,
      exists: true,
      headSha,
      commitsAhead: Number.isFinite(commitsAhead) ? commitsAhead : undefined,
      changedFiles: changed,
      untrackedFiles: untracked,
      cleanState,
    };
  } catch (error) {
    return {
      record,
      exists: true,
      cleanState: "unknown",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function findWorktreeRecord(
  target: string,
  agentDir = resolveAgentConfigDir(),
): ManagedWorktreeRecord | undefined {
  const needle = target.trim();
  if (!needle) return undefined;
  const records = readWorktreeRegistry(agentDir).filter((r) => r.status !== "removed");
  return records.find(
    (r) =>
      r.id === needle ||
      r.branch === needle ||
      r.path === needle ||
      canonical(r.path) === canonical(needle) ||
      r.rexSessionId === needle ||
      r.name === needle,
  );
}

export async function removeManagedWorktree(options: {
  target: string;
  parentCwd: string;
  activeWorktreePaths: ReadonlySet<string>;
  preserve?: boolean;
  killRexSession?: (sessionId: string) => Promise<void>;
  agentDir?: string;
}): Promise<{
  removed: boolean;
  record?: ManagedWorktreeRecord;
  wipCommitSha?: string;
  warnings: string[];
  error?: string;
}> {
  const agentDir = options.agentDir ?? resolveAgentConfigDir();
  const warnings: string[] = [];
  const record = findWorktreeRecord(options.target, agentDir);
  if (!record) {
    return {
      removed: false,
      warnings,
      error: `No managed worktree matched "${options.target}".`,
    };
  }

  if (!pathContains(options.parentCwd, record.principalCheckout)) {
    return {
      removed: false,
      record,
      warnings,
      error: appendNextStep(
        `Refusing cleanup: principal checkout (${record.principalCheckout}) is outside the current session cwd (${options.parentCwd}).`,
        `cd ${shellQuote(record.principalCheckout)} && /rex-worktree remove ${shellQuote(options.target)}`,
      ),
    };
  }

  if (options.activeWorktreePaths.has(canonical(record.path))) {
    return {
      removed: false,
      record,
      warnings,
      error: `Refusing cleanup: an active subagent is still running in ${record.path}. Stop or cancel it first.`,
    };
  }

  await dropLaunchSettingsIfAlone(record.path);
  const inspection = await inspectWorktree(record);
  if (inspection.exists && inspection.cleanState === "unknown") {
    return {
      removed: false,
      record,
      warnings,
      error: `Refusing cleanup: Git state is unknown (${inspection.error ?? "inspection failed"}).`,
    };
  }

  if (inspection.exists && inspection.cleanState === "conflicted") {
    return {
      removed: false,
      record,
      warnings,
      error: `Refusing cleanup: worktree ${record.path} has unresolved merge conflicts.`,
    };
  }

  let wipCommitSha: string | undefined;
  if (inspection.exists && inspection.cleanState === "dirty") {
    if (!options.preserve) {
      return {
        removed: false,
        record,
        warnings,
        error: `Refusing cleanup: worktree ${record.path} has uncommitted/untracked changes (${inspection.changedFiles ?? 0} changed, ${inspection.untrackedFiles ?? 0} untracked). Re-run with preserve=true to create a WIP commit before removal.`,
      };
    }
    await git(["add", "-A"], record.path);
    await git(["commit", "-m", `WIP: preserve ${record.branch} before worktree removal`], record.path);
    wipCommitSha = (await git(["rev-parse", "HEAD"], record.path)).trim();
  }

  if (record.rexSessionId && options.killRexSession) {
    try {
      await options.killRexSession(record.rexSessionId);
    } catch (err) {
      warnings.push(
        `Could not close Rex session ${record.rexSessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (inspection.exists) {
    await git(["worktree", "remove", record.path], record.principalCheckout);
  } else {
    await git(["worktree", "prune"], record.principalCheckout);
    warnings.push("Worktree directory was already missing; pruned stale Git worktree entry.");
  }

  const updated: ManagedWorktreeRecord = { ...record, status: "removed" };
  upsertWorktreeRecord(updated, agentDir);

  return {
    removed: true,
    record: updated,
    ...(wipCommitSha ? { wipCommitSha } : {}),
    warnings,
  };
}
