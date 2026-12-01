import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { formatAcceptLine, verifyAcceptInParent } from "../../src/core/accept.ts";
import { NoticeRateLimiter } from "../../src/core/persistent.ts";
import {
  createManagedWorktree,
  inspectWorktree,
  removeManagedWorktree,
} from "../../src/core/worktree.ts";

describe("Managed Git worktrees, accept checks & persistent notice limits", () => {
  let rootDir: string;
  let repoDir: string;
  let agentDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "rex-wt-test-"));
    repoDir = join(rootDir, "repo");
    agentDir = join(rootDir, "agent");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    writeFileSync(join(repoDir, "README.md"), "# initial\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("creates, inspects, refuses dirty cleanup without preserve, and preserves WIP commit when requested", async () => {
    const wt = await createManagedWorktree({
      id: "wt1",
      name: "ticket-1",
      sourceCwd: repoDir,
      branch: "ticket/1",
      agentDir,
    });
    assert.ok(existsSync(wt.path));
    assert.equal(wt.branch, "ticket/1");

    // Make dirty change inside worktree
    writeFileSync(join(wt.path, "dirty.txt"), "wip\n");
    const dirtyInsp = await inspectWorktree(wt);
    assert.equal(dirtyInsp.cleanState, "dirty");
    assert.equal(dirtyInsp.untrackedFiles, 1);

    // Refuses removal while active
    const blockedActive = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set([realpathSync(wt.path)]),
      agentDir,
    });
    assert.equal(blockedActive.removed, false);
    assert.ok(blockedActive.error?.includes("active subagent"));

    // Refuses removal when dirty without preserve
    const blockedDirty = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      preserve: false,
      agentDir,
    });
    assert.equal(blockedDirty.removed, false);
    assert.ok(blockedDirty.error?.includes("preserve=true"));

    // Refuses removal if parentCwd is outside principal checkout
    const outsideDir = join(rootDir, "outside");
    mkdirSync(outsideDir);
    const blockedOutside = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: outsideDir,
      activeWorktreePaths: new Set(),
      preserve: true,
      agentDir,
    });
    assert.equal(blockedOutside.removed, false);
    assert.ok(blockedOutside.error?.includes("outside the current session cwd"));
    assert.match(blockedOutside.error ?? "", /\ncd /);
    assert.match(blockedOutside.error ?? "", /\/rex-worktree remove ticket\/1$/);

    // Succeeds with preserve=true, kills rex session callback, keeps branch
    let killedSession: string | undefined;
    wt.rexSessionId = "session:wt-mock";
    const { upsertWorktreeRecord } = await import("../../src/core/worktree.ts");
    upsertWorktreeRecord(wt, agentDir);

    const removed = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      preserve: true,
      killRexSession: async (sid) => {
        killedSession = sid;
      },
      agentDir,
    });
    assert.equal(removed.removed, true);
    assert.ok(removed.wipCommitSha);
    assert.equal(killedSession, "session:wt-mock");
    assert.equal(existsSync(wt.path), false);
    // Branch must still exist (never force-deleted!)
    const branches = execFileSync("git", ["branch", "--list", "ticket/1"], { cwd: repoDir, encoding: "utf8" });
    assert.ok(branches.includes("ticket/1"));
  });

  it("removes a worktree whose only untracked file is the launch settings", async () => {
    const wt = await createManagedWorktree({
      id: "wt-settings",
      name: "settings",
      sourceCwd: repoDir,
      branch: "settings/1",
      agentDir,
    });
    const settingsDir = join(wt.path, ".pi");
    mkdirSync(settingsDir);
    writeFileSync(
      join(settingsDir, "settings.json"),
      `${JSON.stringify({ extensions: ["/tmp/child.ts"] }, null, 2)}\n`,
    );

    const removed = await removeManagedWorktree({
      target: "settings/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      agentDir,
    });
    assert.equal(removed.removed, true);
    assert.equal(removed.wipCommitSha, undefined);
    assert.equal(existsSync(wt.path), false);
  });

  it("verifies accept checks independently in parent", async () => {
    const ok = await verifyAcceptInParent({
      accept: { run: "test -f README.md" },
      cwd: repoDir,
      childOutcome: "completed",
    });
    assert.equal(ok.verdict, "accepted");
    assert.ok(formatAcceptLine(ok).startsWith("Check: accepted"));

    const rejected = await verifyAcceptInParent({
      accept: { run: "test -f missing-file.txt" },
      cwd: repoDir,
      childOutcome: "completed",
    });
    assert.equal(rejected.verdict, "rejected");

    const skipped = await verifyAcceptInParent({
      accept: { run: "echo should-not-run" },
      cwd: repoDir,
      childOutcome: "failed",
    });
    assert.equal(skipped.verdict, "skipped");
  });

  it("enforces persistent specialist notice rate limit and cap", () => {
    const limiter = new NoticeRateLimiter(2, 1000);
    assert.equal(limiter.tryConsume(1000).allowed, true);
    assert.equal(limiter.tryConsume(1200).allowed, false); // rate-limited
    assert.equal(limiter.tryConsume(2500).allowed, true);
    const overCap = limiter.tryConsume(5000);
    assert.equal(overCap.allowed, false);
    assert.ok(overCap.reason?.includes("cap"));
  });
});
