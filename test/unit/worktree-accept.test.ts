import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MAX_ACCEPT_TIMEOUT_MS, formatAcceptLine, runAcceptCommand, validateAcceptSpec, verifyAcceptInParent } from "../../src/core/accept.ts";
import { getWorktreeRegistryPath } from "../../src/core/config.ts";
import { classifyRexErrorText, RexClient, RexCliError, type RexExecutor } from "../../src/rex/client.ts";
import { RexSurfaceProvider } from "../../src/rex/surface.ts";
import {
  canonicalPath,
  createManagedWorktree,
  inspectWorktree,
  pathContains,
  readWorktreeRegistry,
  removeManagedWorktree,
  upsertWorktreeRecord,
  withFileLock,
} from "../../src/core/worktree.ts";

describe("Managed Git worktrees and accept checks", () => {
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

  it("blocks removing retained worktrees with live Pi or ordinary subagents in cwd, and enforces branch & kill checks", async () => {
    const wt = await createManagedWorktree({
      id: "wt1",
      name: "ticket-1",
      sourceCwd: repoDir,
      branch: "ticket/1",
      agentDir,
    });
    assert.ok(existsSync(wt.path));
    assert.equal(wt.branch, "ticket/1");
    assert.equal(readWorktreeRegistry(agentDir)[0]?.status, "active");

    // Name alone is NOT matched
    const byName = await removeManagedWorktree({
      target: "ticket-1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      agentDir,
    });
    assert.equal(byName.removed, false);
    assert.match(byName.error ?? "", /No managed worktree matched/);

    // Mark retained WITH a live rexBlockId -> STILL refuses cleanup while Pi is alive or unverified!
    await upsertWorktreeRecord({ ...wt, rexSessionId: "session:wt-mock", rexBlockId: "block:wt-1", status: "retained" }, agentDir);
    const blockedRetainedLive = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectBlock: async () => ({ kind: "present", observedAt: Date.now(), alive: true, ended: false }),
      agentDir,
    });
    assert.equal(blockedRetainedLive.removed, false);
    assert.match(blockedRetainedLive.error ?? "", /process is still running in worktree/);

    const blockedUnavailable = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectBlock: async () => ({ kind: "unavailable", error: "daemon down" }),
      agentDir,
    });
    assert.equal(blockedUnavailable.removed, false);
    assert.match(blockedUnavailable.error ?? "", /could not be inspected/);

    // Ordinary subagent running in a subdirectory of the worktree blocks removal
    const subDir = join(wt.path, "sub");
    mkdirSync(subDir);
    const blockedByCwd = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set([realpathSync(subDir)]),
      inspectBlock: async () => ({ kind: "missing" }),
      agentDir,
    });
    assert.equal(blockedByCwd.removed, false);
    assert.match(blockedByCwd.error ?? "", /active subagent is still using/);
    rmSync(subDir, { recursive: true, force: true });

    // Make dirty change inside worktree
    writeFileSync(join(wt.path, "dirty.txt"), "wip\n");
    const dirtyInsp = await inspectWorktree(wt);
    assert.equal(dirtyInsp.cleanState, "dirty");
    assert.equal(dirtyInsp.untrackedFiles, 1);

    // Refuses removal when dirty without preserve (hint uses worktree ID without shell quotes)
    const blockedDirty = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectBlock: async () => ({ kind: "present", observedAt: Date.now(), alive: false, ended: true, exitCode: 0 }),
      preserve: false,
      agentDir,
    });
    assert.equal(blockedDirty.removed, false);
    assert.match(blockedDirty.error ?? "", /\/rex-worktree remove wt1 --preserve/);

    // Refuses removal if parentCwd is outside principal checkout (hint uses ID, no shell quotes)
    const outsideDir = join(rootDir, "outside");
    mkdirSync(outsideDir);
    const blockedOutside = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: outsideDir,
      activeWorktreePaths: new Set(),
      inspectBlock: async () => ({ kind: "missing" }),
      preserve: true,
      agentDir,
    });
    assert.equal(blockedOutside.removed, false);
    assert.match(blockedOutside.error ?? "", /Open Pi from .* then run: \/rex-worktree remove wt1$/);

    // Refuses removal if killRexSession is passed without inspectSession
    const blockedNoSessionInspect = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectBlock: async () => ({ kind: "missing" }),
      preserve: true,
      killRexSession: async () => {},
      agentDir,
    });
    assert.equal(blockedNoSessionInspect.removed, false);
    assert.match(blockedNoSessionInspect.error ?? "", /without full session block inspection/);

    // Refuses removal if primary block ended BUT a second block in the same Rex session is still alive!
    const blockedOtherBlockAlive = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectSession: async () => ({
        ok: true,
        blocks: [
          { blockId: "block:wt-1", inspection: { kind: "present", observedAt: Date.now(), alive: false, ended: true, exitCode: 0 } },
          { blockId: "block:wt-extra", inspection: { kind: "present", observedAt: Date.now(), alive: true, ended: false } },
        ],
      }),
      preserve: true,
      killRexSession: async () => { throw new Error("must not kill session while another block is alive"); },
      agentDir,
    });
    assert.equal(blockedOtherBlockAlive.removed, false);
    assert.match(blockedOtherBlockAlive.error ?? "", /block:wt-extra/);

    // Real RexSurfaceProvider + removeManagedWorktree NEVER calls killSession when
    // session.view or process fails with method/command/option errors or bare "not_found"
    const p1Scenarios = [
      { name: "unknown-view", viewErr: "unknown session.view method" },
      { name: "unknown-session-cmd", viewErr: "unknown session command: view" },
      { name: "unknown-session-method", viewErr: "unknown session method: view" },
      { name: "bad-session-opt", viewErr: "bad_request: unknown session option" },
      { name: "quoted-method", procErr: 'not_found: method "process" not found' },
      { name: "unknown-block-method", procErr: "unknown block method: process" },
      { name: "unknown-block-cmd", procErr: "unknown block command: process" },
      { name: "bare-not-found", procErr: "not_found" },
    ] as const;
    for (const scenario of p1Scenarios) {
      let killCalls = 0;
      const executor: RexExecutor = {
        async exec(args) {
          if (args[0] === "kill") {
            killCalls += 1;
            return { stdout: "{}", stderr: "", exitCode: 0 };
          }
          if (args[0] === "api" && args[1] === "call" && args[4] === "session.view") {
            if ("viewErr" in scenario) {
              const stderr = scenario.viewErr;
              throw new RexCliError(stderr, classifyRexErrorText(stderr), { exitCode: 1, stderr });
            }
            return {
              stdout: JSON.stringify({
                session_id: "session:wt-mock",
                windows: [{ window_id: "w1", layers: [{ blocks: [{ block_id: "block:wt-1" }] }] }],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (args[0] === "block" && args[1] === "call" && args[6] === "process") {
            const stderr = "procErr" in scenario ? scenario.procErr : "not_found";
            throw new RexCliError(stderr, classifyRexErrorText(stderr), { exitCode: 1, stderr });
          }
          throw new Error(`Unexpected rex args: ${args.join(" ")}`);
        },
      };
      const realSurface = new RexSurfaceProvider({ client: new RexClient(executor) });
      const res = await removeManagedWorktree({
        target: "ticket/1",
        parentCwd: repoDir,
        activeWorktreePaths: new Set(),
        inspectSession: (sid) => realSurface.inspectSessionBlocks(sid),
        inspectBlock: (sid, bid) => realSurface.inspectBlock(sid, bid),
        killRexSession: (sid) => realSurface.killSession(sid),
        preserve: true,
        agentDir,
      });
      assert.equal(res.removed, false, `Expected ${scenario.name} to refuse cleanup`);
      assert.equal(killCalls, 0, `Expected ${scenario.name} to make 0 rex kill calls`);
    }

    // Refuses removal if killRexSession fails (leaves worktree untouched and does NOT create WIP commit)
    const blockedKill = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectSession: async () => ({ ok: true, blocks: [] }),
      preserve: true,
      killRexSession: async () => { throw new Error("rex daemon offline"); },
      agentDir,
    });
    assert.equal(blockedKill.removed, false);
    assert.match(blockedKill.error ?? "", /could not close Rex session/);
    assert.equal(existsSync(wt.path), true);
    assert.equal((await inspectWorktree(wt)).cleanState, "dirty");

    // Concurrent single-flight removal (backed by cross-process lock) refuses overlapping call on the same worktree
    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolve) => { releaseKill = resolve; });
    let killedSession: string | undefined;
    const firstRemoval = removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectSession: async () => ({ ok: true, blocks: [] }),
      preserve: true,
      killRexSession: async (sid) => {
        killedSession = sid;
        await killGate;
      },
      agentDir,
    });
    const waitDeadline = Date.now() + 3_000;
    while (!killedSession && Date.now() < waitDeadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(killedSession, "Expected first removal to enter killRexSession");
    const secondRemoval = await removeManagedWorktree({
      target: "ticket/1",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectSession: async () => ({ ok: true, blocks: [] }),
      preserve: true,
      agentDir,
    });
    assert.equal(secondRemoval.removed, false);
    assert.match(secondRemoval.error ?? "", /already being removed/);
    releaseKill();

    const removed = await firstRemoval;
    assert.equal(removed.removed, true);
    assert.ok(removed.wipCommitSha);
    assert.equal(killedSession, "session:wt-mock");
    assert.equal(existsSync(wt.path), false);
    assert.equal(readWorktreeRegistry(agentDir)[0]?.status, "removed");
    // Stale retained write does NOT resurrect an already-removed record
    await upsertWorktreeRecord({ ...wt, status: "retained" }, agentDir);
    assert.equal(readWorktreeRegistry(agentDir)[0]?.status, "removed");
    const branches = execFileSync("git", ["branch", "--list", "ticket/1"], { cwd: repoDir, encoding: "utf8" });
    assert.ok(branches.includes("ticket/1"));
  });

  it("refuses cleanup/preserve on switched branch or detached HEAD and does not run repo-wide git worktree prune", async () => {
    const wt = await createManagedWorktree({
      id: "wt-branch",
      name: "wt-branch",
      sourceCwd: repoDir,
      branch: "feat/orig",
      agentDir,
    });
    await upsertWorktreeRecord({ ...wt, status: "retained" }, agentDir);

    // Switch to another branch inside worktree
    execFileSync("git", ["checkout", "-b", "feat/other"], { cwd: wt.path });
    writeFileSync(join(wt.path, "other.txt"), "data\n");
    const wrongBranch = await removeManagedWorktree({
      target: "wt-branch",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      preserve: true,
      agentDir,
    });
    assert.equal(wrongBranch.removed, false);
    assert.match(wrongBranch.error ?? "", /currently on branch "feat\/other", not expected branch "feat\/orig"/);

    // Detached HEAD also refuses preserve & cleanup
    execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: wt.path });
    const detached = await removeManagedWorktree({
      target: "wt-branch",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      preserve: true,
      agentDir,
    });
    assert.equal(detached.removed, false);
    assert.match(detached.error ?? "", /currently on detached HEAD/);

    // Switch back and delete directory externally; also create an unrelated missing unmanaged worktree
    execFileSync("git", ["checkout", "feat/orig"], { cwd: wt.path });
    const unmanagedPath = join(rootDir, "unmanaged-wt");
    execFileSync("git", ["worktree", "add", "-b", "unmanaged/branch", unmanagedPath, "HEAD"], { cwd: repoDir });
    rmSync(unmanagedPath, { recursive: true, force: true });
    rmSync(wt.path, { recursive: true, force: true });

    const missingRemoved = await removeManagedWorktree({
      target: "wt-branch",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      agentDir,
    });
    assert.equal(missingRemoved.removed, true);
    assert.match(missingRemoved.warnings[0] ?? "", /without running repo-wide git worktree prune/);
    // Unmanaged worktree entry is still intact in git worktree list (NOT pruned!)
    const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir, encoding: "utf8" });
    assert.ok(wtList.includes("unmanaged/branch"));

    // Mid-flight branch switch between initial check and preserve commit is caught before git add/commit!
    const wtMid = await createManagedWorktree({
      id: "wt-midflight",
      name: "wt-midflight",
      sourceCwd: repoDir,
      branch: "feat/midflight",
      agentDir,
    });
    await upsertWorktreeRecord({ ...wtMid, rexSessionId: "session:mid", status: "retained" }, agentDir);
    writeFileSync(join(wtMid.path, "dirty.txt"), "wip\n");
    const midSwitched = await removeManagedWorktree({
      target: "wt-midflight",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      inspectSession: async () => ({ ok: true, blocks: [] }),
      killRexSession: async () => {
        execFileSync("git", ["checkout", "-b", "feat/sneaky"], { cwd: wtMid.path });
      },
      preserve: true,
      agentDir,
    });
    assert.equal(midSwitched.removed, false);
    assert.match(midSwitched.error ?? "", /currently on branch "feat\/sneaky", not expected branch "feat\/midflight"/);
    assert.equal(existsSync(wtMid.path), true);

    // Active launch state with no verifiable Rex identity refuses automatic removal
    const wtActiveOnly = await createManagedWorktree({
      id: "wt-active-only",
      name: "wt-active-only",
      sourceCwd: repoDir,
      branch: "feat/active-only",
      agentDir,
    });
    const blockedActiveOnly = await removeManagedWorktree({
      target: wtActiveOnly.id,
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      agentDir,
    });
    assert.equal(blockedActiveOnly.removed, false);
    assert.match(blockedActiveOnly.error ?? "", /active or unverified Rex launch state/);
  });

  it("refuses ambiguous targets, validates registry entries, and blocks git creation when registry is corrupt", async () => {
    const repo2 = join(rootDir, "repo2");
    mkdirSync(repo2, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repo2 });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo2 });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo2 });
    writeFileSync(join(repo2, "README.md"), "# repo2\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo2 });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo2 });

    const wt1 = await createManagedWorktree({ id: "w1", name: "a", sourceCwd: repoDir, branch: "feat/shared", agentDir });
    const wt2 = await createManagedWorktree({ id: "w2", name: "b", sourceCwd: repo2, branch: "feat/shared", agentDir });
    await upsertWorktreeRecord({ ...wt1, status: "retained" }, agentDir);
    await upsertWorktreeRecord({ ...wt2, status: "retained" }, agentDir);

    const ambiguous = await removeManagedWorktree({
      target: "feat/shared",
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      agentDir,
    });
    assert.equal(ambiguous.removed, false);
    assert.match(ambiguous.error ?? "", /Multiple managed worktrees matched/);

    // Invalid record structure fails validation
    const regPath = getWorktreeRegistryPath(agentDir);
    writeFileSync(regPath, JSON.stringify([{ id: "bad", status: "bogus" }]));
    assert.throws(() => readWorktreeRegistry(agentDir), /entry #0\.status is invalid/);

    // Corrupt registry fails BEFORE git worktree add (no leaked branch!)
    writeFileSync(regPath, "{ corrupted");
    await assert.rejects(
      () => createManagedWorktree({ id: "w3", name: "c", sourceCwd: repoDir, branch: "feat/no-leak", agentDir }),
      /Malformed JSON in worktree registry/,
    );
    const leaked = execFileSync("git", ["branch", "--list", "feat/no-leak"], { cwd: repoDir, encoding: "utf8" }).trim();
    assert.equal(leaked, "");
    await assert.rejects(() => upsertWorktreeRecord(wt1, agentDir), /Malformed JSON in worktree registry/);
  });

  it("coordinates multi-process registry writes without losing updates and never steals a live lock", async () => {
    const lockPath = join(rootDir, "test.lock");
    // Dead PID lock is atomically recovered
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, token: "dead-token" }));
    const recovered = await withFileLock(lockPath, () => "acquired");
    assert.equal(recovered, "acquired");
    assert.equal(existsSync(lockPath), false);

    // Live PID lock is NEVER stolen and times out safely while leaving the live lock intact
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "live-token" }));
    await assert.rejects(() => withFileLock(lockPath, () => "nope", { timeoutMs: 80 }), /Timed out waiting for lock/);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "live-token");
    rmSync(lockPath, { force: true });

    // Unreadable directory standing at lockPath throws immediately instead of spinning in a busy loop
    const dirLockPath = join(rootDir, "dir-as.lock");
    mkdirSync(dirLockPath);
    await assert.rejects(() => withFileLock(dirLockPath, () => "nope", { timeoutMs: 2_000 }), /Cannot read lock file/);
    rmSync(dirLockPath, { recursive: true, force: true });

    // Dangling symlink standing at lockPath throws immediately instead of spinning EEXIST+ENOENT
    const symlinkLockPath = join(rootDir, "dangling.lock");
    symlinkSync(join(rootDir, "does-not-exist"), symlinkLockPath);
    await assert.rejects(() => withFileLock(symlinkLockPath, () => "nope", { timeoutMs: 2_000 }), /dangling symbolic link/);
    rmSync(symlinkLockPath, { force: true });

    // Multi-process concurrent upsertWorktreeRecord via 6 parallel Node child processes ALL racing on a dead stale lock!
    const regLockPath = `${getWorktreeRegistryPath(agentDir)}.lock`;
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(regLockPath, JSON.stringify({ pid: 999_999_999, token: "stale-dead-owner" }));
    const script = [
      'import { upsertWorktreeRecord } from "./src/core/worktree.ts";',
      "const id = process.argv[1];",
      "const agentDir = process.argv[2];",
      "const repoDir = process.argv[3];",
      'await upsertWorktreeRecord({ id, name: id, branch: `b/${id}`, baseSha: "abc", path: `${repoDir}/${id}`, sourceCwd: repoDir, principalCheckout: repoDir, createdAt: new Date().toISOString(), status: "retained" }, agentDir);',
    ].join("\n");
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6"];
    await Promise.all(ids.map((id) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, id, agentDir, repoDir], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += String(d); });
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`child ${id} exited ${code}: ${stderr}`));
      });
    })));
    const all = readWorktreeRegistry(agentDir);
    assert.deepEqual(all.map((r) => r.id).sort(), ids);

    // Cross-process single-flight remove lock blocks removal when another live PID holds the remove lock
    const wtXproc = await createManagedWorktree({ id: "wt-xproc", name: "xproc", sourceCwd: repoDir, branch: "feat/xproc", agentDir });
    await upsertWorktreeRecord({ ...wtXproc, status: "retained" }, agentDir);
    const removeLockDir = join(agentDir, "rex-agents", "worktree-remove-locks");
    mkdirSync(removeLockDir, { recursive: true });
    const xprocLock = join(removeLockDir, `${wtXproc.id}.lock`);
    writeFileSync(xprocLock, JSON.stringify({ pid: process.pid, token: "other-live-proc" }));
    const blockedByOtherProc = await removeManagedWorktree({
      target: wtXproc.id,
      parentCwd: repoDir,
      activeWorktreePaths: new Set(),
      agentDir,
    });
    assert.equal(blockedByOtherProc.removed, false);
    assert.match(blockedByOtherProc.error ?? "", /already being removed/);
    rmSync(xprocLock, { force: true });

    // Symlink & case-alias path canonicalization (including non-existent leaf directories)
    const freshAgentDir = join(rootDir, "fresh-agent");
    mkdirSync(freshAgentDir, { recursive: true });
    const agentAlias = join(rootDir, "fresh-agent-alias");
    symlinkSync(freshAgentDir, agentAlias);
    const missingAliasedPath = join(agentAlias, "rex-agents", "worktrees", "repo-1234", "feat-not-created-yet");
    const worktreesRoot = join(freshAgentDir, "rex-agents", "worktrees");
    assert.equal(canonicalPath(missingAliasedPath), join(realpathSync(freshAgentDir), "rex-agents", "worktrees", "repo-1234", "feat-not-created-yet"));
    assert.equal(pathContains(worktreesRoot, missingAliasedPath), true);

    // Partial git worktree add failure (post-checkout hook fails after creating checkout dir) marks record retained
    const hookRepo = join(rootDir, "hook-repo");
    mkdirSync(hookRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: hookRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: hookRepo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: hookRepo });
    writeFileSync(join(hookRepo, "README.md"), "# hook\n");
    execFileSync("git", ["add", "README.md"], { cwd: hookRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: hookRepo });
    writeFileSync(join(hookRepo, ".git", "hooks", "post-checkout"), "#!/bin/bash\nexit 1\n", { mode: 0o700 });
    const hookAgentDir = join(rootDir, "hook-agent");
    mkdirSync(hookAgentDir, { recursive: true });
    await assert.rejects(
      () => createManagedWorktree({ id: "wt-hook-fail", name: "hook", sourceCwd: hookRepo, branch: "feat/hook-fail", agentDir: hookAgentDir }),
      /partially created.*marked retained/,
    );
    const partialWtRec = readWorktreeRegistry(hookAgentDir).find((r) => r.id === "wt-hook-fail");
    assert.equal(partialWtRec?.status, "retained");
    assert.equal(existsSync(partialWtRec!.path), true);
    const cleanedPartial = await removeManagedWorktree({
      target: "wt-hook-fail",
      parentCwd: hookRepo,
      activeWorktreePaths: new Set(),
      agentDir: hookAgentDir,
    });
    assert.equal(cleanedPartial.removed, true);

    // If saving retained fails after partial git worktree add, report the registry error honestly (do not claim "marked retained")
    const regPathHook = getWorktreeRegistryPath(hookAgentDir);
    writeFileSync(
      join(hookRepo, ".git", "hooks", "post-checkout"),
      `#!/bin/bash\nprintf '{corrupted' > '${regPathHook.replace(/'/g, "'\\''")}'\nexit 1\n`,
      { mode: 0o700 },
    );
    await assert.rejects(
      () => createManagedWorktree({ id: "wt-hook-regfail", name: "hook2", sourceCwd: hookRepo, branch: "feat/hook-regfail", agentDir: hookAgentDir }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /updating the worktree registry failed/);
        assert.doesNotMatch(error.message, /marked retained/);
        return true;
      },
    );

    // Conditional real case-insensitive filesystem identity test (macOS APFS / case-insensitive volumes)
    const wtCase = await createManagedWorktree({ id: "wt-case", name: "case", sourceCwd: repoDir, branch: "feat/case", agentDir: freshAgentDir });
    const wtRootReal = join(freshAgentDir, "rex-agents", "worktrees");
    const wtRootUpper = join(freshAgentDir, "rex-agents", "WORKTREES");
    const stLower = statSync(wtRootReal, { bigint: true, throwIfNoEntry: false });
    const stUpper = statSync(wtRootUpper, { bigint: true, throwIfNoEntry: false });
    if (stLower && stUpper && stLower.dev === stUpper.dev && stLower.ino === stUpper.ino) {
      const caseAlias = wtCase.path.replace(join("rex-agents", "worktrees"), join("rex-agents", "WORKTREES"));
      assert.notEqual(caseAlias, wtCase.path);
      assert.equal(canonicalPath(caseAlias), canonicalPath(wtCase.path));
      assert.equal(pathContains(wtRootReal, caseAlias), true);
      assert.equal(pathContains(wtCase.path, caseAlias), true);
      assert.equal(pathContains(caseAlias, wtCase.path), true);
    }
  });

  it("treats a project settings file as a user change during worktree removal", async () => {
    const wt = await createManagedWorktree({
      id: "wt-settings",
      name: "settings",
      sourceCwd: repoDir,
      branch: "settings/1",
      agentDir,
    });
    await upsertWorktreeRecord({ ...wt, status: "retained" }, agentDir);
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
    assert.equal(removed.removed, false);
    assert.match(removed.error ?? "", /preserve: true/);
    assert.equal(existsSync(join(settingsDir, "settings.json")), true);
  });

  it("verifies accept checks, enforces timeout bounds, keeps tail output, and kills orphaned TERM-ignoring descendants", async () => {
    assert.throws(() => validateAcceptSpec({ run: "  " }), /non-empty/);
    assert.throws(() => validateAcceptSpec({ run: "true", timeoutMs: 0 }), /integer between 1/);
    assert.throws(() => validateAcceptSpec({ run: "true", timeoutMs: -5 }), /integer between 1/);
    assert.throws(() => validateAcceptSpec({ run: "true", timeoutMs: 1.5 }), /integer between 1/);
    assert.throws(() => validateAcceptSpec({ run: "true", timeoutMs: MAX_ACCEPT_TIMEOUT_MS + 1 }), /integer between 1/);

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
      accept: { run: "touch ran-after-failure" },
      cwd: repoDir,
      childOutcome: "failed",
    });
    assert.equal(skipped.verdict, "skipped");
    assert.equal(existsSync(join(repoDir, "ran-after-failure")), false);

    // Captures true tail past 6000 chars
    const tailRes = await runAcceptCommand(
      'node -e "process.stdout.write(\'A\'.repeat(8000) + \'FINAL_TAIL_MARKER\')"',
      repoDir,
    );
    assert.equal(tailRes.exitCode, 0);
    assert.ok(tailRes.output.includes("FINAL_TAIL_MARKER"));

    // Spawn a descendant that ignores SIGTERM and detaches stdio so parent bash exits early on SIGTERM;
    // record BOTH outer shell PID ($$) and true background descendant PID ($!) and verify descendant is dead (ESRCH)!
    const pidFile = join(rootDir, "orphan.pid");
    const shellPidFile = join(rootDir, "shell.pid");
    const timedOut = await runAcceptCommand(
      `echo $$ > "${shellPidFile}"; (trap '' TERM; exec >/dev/null 2>&1; exec sleep 30) & echo $! > "${pidFile}"; wait`,
      repoDir,
      { timeoutMs: 200 },
    );
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.terminated, true);
    const shellPid = Number.parseInt(readFileSync(shellPidFile, "utf8").trim(), 10);
    const orphanPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    assert.ok(Number.isInteger(orphanPid) && orphanPid > 0);
    assert.notEqual(orphanPid, shellPid, "Test must track true background descendant PID ($!), not outer shell PID ($$)");
    let alive = true;
    try {
      process.kill(orphanPid, 0);
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
    assert.equal(alive, false, `Expected orphaned descendant pid ${orphanPid} to be killed`);

    // Normal shell exit leaving a detached-stdio background process does NOT falsely report terminated=true
    // at EITHER runAcceptCommand or verifyAcceptInParent!
    const bgPidFile = join(rootDir, "bg.pid");
    const bgRes = await runAcceptCommand(
      `(exec >/dev/null 2>&1; exec sleep 5) & echo $! > "${bgPidFile}"; exit 0`,
      repoDir,
      { timeoutMs: 5_000 },
    );
    assert.equal(bgRes.exitCode, 0);
    assert.equal(bgRes.terminated, false);
    const bgPid = Number.parseInt(readFileSync(bgPidFile, "utf8").trim(), 10);
    try { process.kill(bgPid, "SIGKILL"); } catch {}

    const bgPidFile2 = join(rootDir, "bg2.pid");
    const parentBg = await verifyAcceptInParent({
      accept: { run: `(exec >/dev/null 2>&1; exec sleep 5) & echo $! > "${bgPidFile2}"; exit 0`, timeoutMs: 5_000 },
      cwd: repoDir,
      childOutcome: "completed",
    });
    assert.equal(parentBg.verdict, "accepted");
    assert.equal(parentBg.terminated, false);
    const bgPid2 = Number.parseInt(readFileSync(bgPidFile2, "utf8").trim(), 10);
    try { process.kill(bgPid2, "SIGKILL"); } catch {}
  });
});
