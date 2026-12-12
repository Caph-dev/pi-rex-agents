import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function parseFileLockPayload(raw: string): { pid: number; token: string } | null {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    if (typeof parsed.pid === "number" && typeof parsed.token === "string" && parsed.token.length > 0) {
      return { pid: parsed.pid, token: parsed.token };
    }
  } catch {
    // ignore malformed lock payload
  }
  return null;
}

export function readLockFileStrict(lockPath: string): { kind: "ok"; raw: string } | { kind: "missing" } {
  try {
    return { kind: "ok", raw: readFileSync(lockPath, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        if (lstatSync(lockPath).isSymbolicLink()) {
          throw new Error(`Cannot use lock path (${lockPath}): dangling symbolic link.`);
        }
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
        throw lstatError;
      }
      return { kind: "missing" };
    }
    throw new Error(
      `Cannot read lock file (${lockPath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Atomically replace a stale lock file while holding a brief `.recover` guard so concurrent
 * processes recovering the same dead lock never clobber a newly acquired live lock.
 */
export async function tryTakeoverStaleLock(
  lockPath: string,
  replacementPayload: string,
  checkStale: (raw: string) => Promise<boolean> | boolean,
): Promise<"acquired" | "missing" | "busy"> {
  const recoverPath = `${lockPath}.recover`;
  const recoverToken = randomUUID();
  try {
    writeFileSync(recoverPath, JSON.stringify({ pid: process.pid, token: recoverToken }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const rec = readLockFileStrict(recoverPath);
    if (rec.kind === "ok") {
      const existing = parseFileLockPayload(rec.raw);
      if (existing && !isPidAlive(existing.pid)) {
        rmSync(recoverPath, { force: true });
      }
    }
    return "busy";
  }

  try {
    const current = readLockFileStrict(lockPath);
    if (current.kind === "missing") return "missing";
    if (!(await checkStale(current.raw))) return "busy";

    const tmp = `${lockPath}.takeover-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmp, replacementPayload, { flag: "wx", mode: 0o600 });
      renameSync(tmp, lockPath);
      return "acquired";
    } finally {
      rmSync(tmp, { force: true });
    }
  } finally {
    try {
      if (parseFileLockPayload(readFileSync(recoverPath, "utf8"))?.token === recoverToken) {
        rmSync(recoverPath, { force: true });
      }
    } catch {
      // ignore
    }
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options?: { timeoutMs?: number; busyMessage?: string },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token });
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      writeFileSync(lockPath, payload, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readLockFileStrict(lockPath);
      if (existing.kind === "ok") {
        const parsed = parseFileLockPayload(existing.raw);
        if (parsed && !isPidAlive(parsed.pid)) {
          const takeover = await tryTakeoverStaleLock(lockPath, payload, (freshRaw) => {
            const fresh = parseFileLockPayload(freshRaw);
            return Boolean(fresh && !isPidAlive(fresh.pid));
          });
          if (takeover === "acquired") break;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(options?.busyMessage ?? `Timed out waiting for lock (${lockPath}).`);
      }
      await sleep(25);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      if (parseFileLockPayload(readFileSync(lockPath, "utf8"))?.token === token) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // ignore
    }
  }
}
