import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { RexCliError, type BlockInspection } from "../rex/client.ts";
import type { SessionBlocksInspection } from "../rex/surface.ts";
import { getRexAgentsConfigDir, getWorktreeRegistryPath, resolveAgentConfigDir } from "./config.ts";
import { slugifyName } from "./host-text.ts";
import { withFileLock } from "./lock.ts";

export { withFileLock };

const execFileAsync = promisify(execFile);
const VALID_WORKTREE_STATUSES = new Set(["active", "retained", "cancelled", "removed"] as const);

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

interface GitWorktreeEntry {
  path: string;
  branch?: string;
  detached: boolean;
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, LC_MESSAGES: "C", LANGUAGE: "C" },
  });
  return stdout;
}

function nativeRealpath(path: string): string {
  return typeof realpathSync.native === "function" ? realpathSync.native(path) : realpathSync(path);
}

/**
 * Resolve symlinks and native OS path casing (e.g. `/tmp` -> `/private/tmp`, APFS case aliases).
 * When the leaf path does not exist yet, canonicalizes the nearest existing ancestor.
 */
export function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return nativeRealpath(abs);
  } catch {
    const suffix: string[] = [];
    let cur = abs;
    for (;;) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      suffix.push(basename(cur));
      cur = parent;
      try {
        return join(nativeRealpath(cur), ...suffix.reverse());
      } catch {
        // continue walking upward
      }
    }
  }
}

export function pathContains(parentPath: string, childPath: string): boolean {
  const rel = relative(canonicalPath(parentPath), canonicalPath(childPath));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function validateWorktreeRecord(raw: unknown, regPath: string, index: number): ManagedWorktreeRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid worktree registry (${regPath}): entry #${index} must be an object.`);
  }
  const r = raw as Record<string, unknown>;
  const reqString = (key: string): string => {
    const value = r[key];
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Invalid worktree registry (${regPath}): entry #${index}.${key} must be a non-empty string.`);
    }
    return value;
  };
  const optString = (key: string): string | undefined => {
    const value = r[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      throw new Error(`Invalid worktree registry (${regPath}): entry #${index}.${key} must be a string.`);
    }
    return value || undefined;
  };
  const status = r.status;
  if (typeof status !== "string" || !VALID_WORKTREE_STATUSES.has(status as ManagedWorktreeRecord["status"])) {
    throw new Error(`Invalid worktree registry (${regPath}): entry #${index}.status is invalid.`);
  }
  const rexSessionId = optString("rexSessionId");
  const rexBlockId = optString("rexBlockId");
  const parentSessionId = optString("parentSessionId");
  return {
    id: reqString("id"),
    name: reqString("name"),
    branch: reqString("branch"),
    baseSha: reqString("baseSha"),
    path: reqString("path"),
    sourceCwd: reqString("sourceCwd"),
    principalCheckout: reqString("principalCheckout"),
    createdAt: reqString("createdAt"),
    status: status as ManagedWorktreeRecord["status"],
    ...(rexSessionId ? { rexSessionId } : {}),
    ...(rexBlockId ? { rexBlockId } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
  };
}

export function readWorktreeRegistry(agentDir = resolveAgentConfigDir()): ManagedWorktreeRecord[] {
  const regPath = getWorktreeRegistryPath(agentDir);
  let text: string;
  try {
    text = readFileSync(regPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`Cannot read worktree registry (${regPath}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Malformed JSON in worktree registry (${regPath}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid worktree registry (${regPath}): expected a JSON array.`);
  }
  return parsed.map((entry, index) => validateWorktreeRecord(entry, regPath, index));
}

export function writeWorktreeRegistry(
  records: readonly ManagedWorktreeRecord[],
  agentDir = resolveAgentConfigDir(),
): void {
  const regPath = getWorktreeRegistryPath(agentDir);
  mkdirSync(dirname(regPath), { recursive: true, mode: 0o700 });
  const tmp = `${regPath}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(tmp, regPath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function upsertWorktreeRecord(
  record: ManagedWorktreeRecord,
  agentDir = resolveAgentConfigDir(),
): Promise<void> {
  const lockPath = `${getWorktreeRegistryPath(agentDir)}.lock`;
  await withFileLock(lockPath, () => {
    const current = readWorktreeRegistry(agentDir);
    const existing = current.find((r) => r.id === record.id);
    if (existing?.status === "removed" && record.status !== "removed") {
      return;
    }
    const next = current.filter((r) => r.id !== record.id);
    next.push(record);
    writeWorktreeRegistry(next, agentDir);
  });
}

export async function resolvePrincipalCheckout(cwd: string): Promise<string> {
  const top = (await git(["rev-parse", "--show-toplevel"], cwd)).trim();
  const commonDirRaw = (await git(["rev-parse", "--git-common-dir"], cwd)).trim();
  const commonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(cwd, commonDirRaw);
  const canonicalCommonDir = canonicalPath(commonDir);
  return basename(canonicalCommonDir) === ".git" ? dirname(canonicalCommonDir) : canonicalPath(top);
}

async function listGitWorktrees(principalCheckout: string): Promise<GitWorktreeEntry[]> {
  const raw = await git(["worktree", "list", "--porcelain"], principalCheckout);
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: canonicalPath(line.slice("worktree ".length).trim()), detached: false };
    } else if (current && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length).trim();
    } else if (current && line === "detached") {
      current.detached = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

export async function createManagedWorktree(options: {
  id: string;
  name: string;
  sourceCwd: string;
  branch: string;
  base?: string;
  parentSessionId?: string;
  agentDir?: string;
}): Promise<ManagedWorktreeRecord> {
  const agentDir = options.agentDir ?? resolveAgentConfigDir();
  // Verify registry readability before mutating Git.
  readWorktreeRegistry(agentDir);

  const sourceCwd = canonicalPath(options.sourceCwd);
  const principalCheckout = await resolvePrincipalCheckout(sourceCwd).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/i.test(message)) {
      throw new Error(
        `${message.trim()}\nOpen Pi from a Git repository root, then run: /rex-worktree ${options.branch}`,
        { cause: error },
      );
    }
    throw error;
  });
  const baseRef = options.base?.trim() || "HEAD";
  const baseSha = (await git(["rev-parse", "--verify", `${baseRef}^{commit}`], sourceCwd)).trim();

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
  const canonicalWtRoot = canonicalPath(wtRoot);

  let wtPath = join(canonicalWtRoot, branchSlug);
  if (existsSync(wtPath)) {
    wtPath = join(canonicalWtRoot, `${branchSlug}-${options.id.slice(0, 6)}`);
  }

  const makeRecord = (path: string, status: ManagedWorktreeRecord["status"]): ManagedWorktreeRecord => ({
    id: options.id,
    name: options.name,
    branch: options.branch,
    baseSha,
    path,
    sourceCwd,
    principalCheckout,
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    createdAt: new Date().toISOString(),
    status,
  });

  try {
    await git(["worktree", "add", "-b", options.branch, wtPath, baseSha], principalCheckout);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const stderrText =
      error && typeof error === "object" && "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
        ? (error as { stderr: string }).stderr
        : "";
    const preexisting = /\balready exists\b/i.test(`${errorMessage}\n${stderrText}`);

    // If git created a real checkout before failing (e.g. post-checkout hook failed), retain it so /rex-worktree remove can clean it.
    if (!preexisting && existsSync(wtPath)) {
      const partial = makeRecord(canonicalPath(wtPath), "retained");
      const checkoutErr = await verifyActualWorktreeCheckout(partial).catch(() => "invalid");
      if (checkoutErr === null) {
        try {
          await upsertWorktreeRecord(partial, agentDir);
          throw new Error(
            `${errorMessage}\nWorktree directory was partially created at ${partial.path} and marked retained (id=${partial.id}).\nInspect or remove it with: /rex-worktree remove ${partial.id}`,
            { cause: error },
          );
        } catch (regErr) {
          if (regErr instanceof Error && regErr.cause === error) throw regErr;
          throw new Error(
            `${errorMessage}\nWorktree directory was partially created at ${partial.path} (id=${partial.id}), but updating the worktree registry failed (${regErr instanceof Error ? regErr.message : String(regErr)}).`,
            { cause: error },
          );
        }
      }
    }
    throw error;
  }

  const record = makeRecord(canonicalPath(wtPath), "active");
  await upsertWorktreeRecord(record, agentDir);
  return record;
}

export async function inspectWorktree(record: ManagedWorktreeRecord): Promise<WorktreeInspection> {
  if (!existsSync(record.path)) {
    return { record, exists: false, cleanState: "unknown", error: "Worktree directory does not exist on disk" };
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
      record, exists: true, headSha, cleanState,
      commitsAhead: Number.isFinite(commitsAhead) ? commitsAhead : undefined,
      changedFiles: changed, untrackedFiles: untracked,
    };
  } catch (error) {
    return { record, exists: true, cleanState: "unknown", error: error instanceof Error ? error.message : String(error) };
  }
}

export function findMatchingWorktreeRecords(
  target: string,
  agentDir = resolveAgentConfigDir(),
): ManagedWorktreeRecord[] {
  const needle = target.trim();
  if (!needle) return [];
  const canonicalNeedle = canonicalPath(needle);
  const records = readWorktreeRegistry(agentDir).filter((r) => r.status !== "removed");
  return records.filter(
    (r) =>
      r.id === needle ||
      r.branch === needle ||
      r.path === needle ||
      canonicalPath(r.path) === canonicalNeedle ||
      r.rexSessionId === needle,
  );
}

async function verifyActualWorktreeCheckout(record: ManagedWorktreeRecord): Promise<string | null> {
  let actualTop: string;
  let actualPrincipal: string;
  try {
    actualTop = canonicalPath((await git(["rev-parse", "--show-toplevel"], record.path)).trim());
    actualPrincipal = await resolvePrincipalCheckout(record.path);
  } catch (error) {
    return `Refusing cleanup: ${record.path} is not a valid Git checkout (${error instanceof Error ? error.message : String(error)}).`;
  }
  if (actualTop !== canonicalPath(record.path)) {
    return `Refusing cleanup: ${record.path} is not the root of a Git worktree (resolved to ${actualTop}).`;
  }
  if (actualPrincipal !== canonicalPath(record.principalCheckout)) {
    return `Refusing cleanup: ${record.path} belongs to repository ${actualPrincipal}, not ${record.principalCheckout}.`;
  }
  let symbolicBranch: string;
  try {
    symbolicBranch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], record.path)).trim();
  } catch {
    return `Refusing cleanup: worktree ${record.path} is currently on detached HEAD, not expected branch "${record.branch}". Switch back or commit manually before removing.`;
  }
  if (symbolicBranch !== record.branch) {
    return `Refusing cleanup: worktree ${record.path} is currently on branch "${symbolicBranch}", not expected branch "${record.branch}". Switch back or commit manually before removing.`;
  }
  return null;
}

export async function removeManagedWorktree(options: {
  target: string;
  parentCwd: string;
  activeWorktreePaths: ReadonlySet<string>;
  preserve?: boolean;
  inspectSession?: (sessionId: string) => Promise<SessionBlocksInspection>;
  inspectBlock?: (sessionId: string | undefined, blockId: string) => Promise<BlockInspection>;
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
  const refuse = (error: string, record?: ManagedWorktreeRecord) => ({ removed: false, record, warnings, error });

  let matches: ManagedWorktreeRecord[];
  try {
    matches = findMatchingWorktreeRecords(options.target, agentDir);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  if (matches.length === 0) return refuse(`No managed worktree matched "${options.target}".`);
  if (matches.length > 1) {
    const candidates = matches.map((item) => `- ${item.id} (${item.branch}) ${item.path}`).join("\n");
    return refuse(
      `Multiple managed worktrees matched "${options.target}". Target by exact path or worktree ID:\n${candidates}`,
    );
  }
  const initialRecord = matches[0];
  const removeLockPath = join(dirname(getWorktreeRegistryPath(agentDir)), "worktree-remove-locks", `${initialRecord.id}.lock`);

  let enteredBody = false;
  try {
    return await withFileLock(
      removeLockPath,
      async () => {
        enteredBody = true;
        const record = readWorktreeRegistry(agentDir).find((entry) => entry.id === initialRecord.id);
        if (!record || record.status === "removed") {
          return refuse(`Worktree ${initialRecord.id} (${initialRecord.branch}) has already been removed.`, record ?? initialRecord);
        }

        if (!pathContains(options.parentCwd, record.principalCheckout)) {
          return refuse(
            `Refusing cleanup: principal checkout (${record.principalCheckout}) is outside the current session cwd (${options.parentCwd}).\nOpen Pi from ${record.principalCheckout}, then run: /rex-worktree remove ${record.id}`,
            record,
          );
        }

        const recordCanonicalPath = canonicalPath(record.path);
        for (const activePath of options.activeWorktreePaths) {
          if (pathContains(recordCanonicalPath, activePath) || pathContains(activePath, recordCanonicalPath)) {
            return refuse(`Refusing cleanup: an active subagent is still using ${record.path}. Stop or cancel it first.`, record);
          }
        }

        // Verify Rex session / block state before any destructive session kill or git removal.
        if (record.rexSessionId && options.inspectSession) {
          const sessionInspection = await options.inspectSession(record.rexSessionId);
          if (!sessionInspection.ok) {
            return refuse(
              `Refusing cleanup: Rex session ${record.rexSessionId} for worktree ${record.path} could not be inspected (${sessionInspection.error}).`,
              record,
            );
          }
          for (const { blockId, inspection: blockInspection } of sessionInspection.blocks) {
            if (blockInspection.kind === "present" && blockInspection.alive) {
              return refuse(
                `Refusing cleanup: a process is still running in worktree ${record.path} (Rex session ${record.rexSessionId}, block ${blockId}). Exit all processes in that Rex session or stop the run first.`,
                record,
              );
            }
            if (blockInspection.kind === "unavailable") {
              return refuse(
                `Refusing cleanup: Rex block ${blockId} in session ${record.rexSessionId} for worktree ${record.path} could not be inspected (${blockInspection.error}).`,
                record,
              );
            }
          }
        } else if (record.rexSessionId && (options.killRexSession || !record.rexBlockId)) {
          return refuse(
            `Refusing cleanup: Rex session ${record.rexSessionId} for worktree ${record.path} cannot be verified or closed without full session block inspection.`,
            record,
          );
        } else if (record.rexBlockId) {
          if (!options.inspectBlock) {
            return refuse(
              `Refusing cleanup: worktree ${record.path} has Rex block ${record.rexBlockId} and its live process state could not be checked.`,
              record,
            );
          }
          const blockInspection = await options.inspectBlock(record.rexSessionId, record.rexBlockId);
          if (blockInspection.kind === "present" && blockInspection.alive) {
            return refuse(
              `Refusing cleanup: a process is still running in worktree ${record.path} (Rex block ${record.rexBlockId}). Exit Pi in that worktree pane or stop the run first.`,
              record,
            );
          }
          if (blockInspection.kind === "unavailable") {
            return refuse(
              `Refusing cleanup: Rex block ${record.rexBlockId} for worktree ${record.path} could not be inspected (${blockInspection.error}).`,
              record,
            );
          }
        } else if (record.status === "active") {
          return refuse(
            `Refusing cleanup: worktree ${record.path} has an active or unverified Rex launch state and cannot be safely removed automatically.`,
            record,
          );
        }

        const inspection = await inspectWorktree(record);
        if (inspection.exists) {
          let gitWorktrees: GitWorktreeEntry[];
          try {
            gitWorktrees = await listGitWorktrees(record.principalCheckout);
          } catch (error) {
            return refuse(
              `Refusing cleanup: could not verify Git worktree membership in ${record.principalCheckout}: ${error instanceof Error ? error.message : String(error)}`,
              record,
            );
          }
          const gitEntry = gitWorktrees.find((entry) => entry.path === recordCanonicalPath);
          if (!gitEntry) {
            return refuse(
              `Refusing cleanup: ${record.path} is not registered as a Git worktree of ${record.principalCheckout}.`,
              record,
            );
          }
          if (gitEntry.detached || gitEntry.branch !== record.branch) {
            const actual = gitEntry.detached ? "detached HEAD" : `branch "${gitEntry.branch ?? "unknown"}"`;
            return refuse(
              `Refusing cleanup: worktree ${record.path} is currently on ${actual}, not expected branch "${record.branch}". Switch back or commit manually before removing.`,
              record,
            );
          }
          const checkoutError = await verifyActualWorktreeCheckout(record);
          if (checkoutError) return refuse(checkoutError, record);
        }

        if (inspection.exists && inspection.cleanState === "unknown") {
          return refuse(`Refusing cleanup: Git state is unknown (${inspection.error ?? "inspection failed"}).`, record);
        }
        if (inspection.cleanState === "conflicted") {
          return refuse(`Refusing cleanup: worktree ${record.path} has unresolved merge conflicts.`, record);
        }
        if (inspection.cleanState === "dirty" && !options.preserve) {
          const changes = `${inspection.changedFiles ?? 0} changed, ${inspection.untrackedFiles ?? 0} untracked`;
          return refuse(
            `Refusing cleanup: worktree ${record.path} has uncommitted/untracked changes (${changes}). Re-run with preserve: true (or /rex-worktree remove ${record.id} --preserve) to create a WIP commit before removal.`,
            record,
          );
        }

        if (record.rexSessionId && options.killRexSession) {
          try {
            await options.killRexSession(record.rexSessionId);
          } catch (err) {
            const missing = err instanceof RexCliError && err.kind === "session_not_found";
            if (!missing) {
              return refuse(
                `Refusing cleanup: could not close Rex session ${record.rexSessionId}: ${err instanceof Error ? err.message : String(err)}`,
                record,
              );
            }
          }
        }

        let wipCommitSha: string | undefined;
        if (inspection.exists && inspection.cleanState === "dirty" && options.preserve) {
          const preCommitError = await verifyActualWorktreeCheckout(record);
          if (preCommitError) return refuse(preCommitError, record);
          await git(["add", "-A"], record.path);
          await git(["commit", "-m", `WIP: preserve ${record.branch} before worktree removal`], record.path);
          wipCommitSha = (await git(["rev-parse", "HEAD"], record.path)).trim();
        }

        if (inspection.exists) {
          const preRemoveError = await verifyActualWorktreeCheckout(record);
          if (preRemoveError) return refuse(preRemoveError, record);
          await git(["worktree", "remove", record.path], record.principalCheckout);
        } else {
          warnings.push(
            "Worktree directory was already missing on disk; marked removed in registry without running repo-wide git worktree prune.",
          );
        }

        const updated: ManagedWorktreeRecord = { ...record, status: "removed" };
        await upsertWorktreeRecord(updated, agentDir);

        return { removed: true, record: updated, wipCommitSha, warnings };
      },
      {
        timeoutMs: 0,
        busyMessage: `Worktree ${initialRecord.id} (${initialRecord.branch}) is already being removed.`,
      },
    );
  } catch (error) {
    if (!enteredBody) {
      return refuse(error instanceof Error ? error.message : String(error), initialRecord);
    }
    throw error;
  }
}
