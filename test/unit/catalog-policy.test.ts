import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  PARENT_ORCHESTRATION_TOOLS,
  discoverAllAgents,
  discoverVisibleAgents,
  inspectAgentCatalog,
  loadAgentDefinition,
  resolveDenyTools,
} from "../../src/core/catalog.ts";
import {
  allocateChildSessionFile,
  findLastAssistantMessage,
  getLaunchPolicyPath,
  readLaunchPolicy,
  readSessionHeaderCwd,
  seedChildSessionFile,
  writeLaunchPolicy,
} from "../../src/core/session.ts";

describe("Catalog precedence, deny-tools & session launch policy", () => {
  let rootDir: string;
  let projectDir: string;
  let agentDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "rex-catalog-test-"));
    projectDir = join(rootDir, "proj");
    agentDir = join(rootDir, "agent");
    mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });
    mkdirSync(join(agentDir, "agents"), { recursive: true });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("enforces project > global > bundled precedence and respects disable-model-invocation", () => {
    writeFileSync(
      join(agentDir, "agents", "scout.md"),
      "---\nname: scout\ndescription: Global scout\n---\nGlobal body",
    );
    writeFileSync(
      join(projectDir, ".pi", "agents", "scout.md"),
      "---\nname: scout\ndescription: Project scout\n---\nProject body",
    );
    writeFileSync(
      join(projectDir, ".pi", "agents", "worker.md"),
      "---\nname: worker\ndisable-model-invocation: true\n---\nHidden project worker",
    );

    const loaded = loadAgentDefinition("scout", { cwd: projectDir, agentDir });
    assert.equal(loaded?.source, "project");
    assert.equal(loaded?.description, "Project scout");

    const visible = discoverVisibleAgents({ cwd: projectDir, agentDir });
    assert.equal(visible.some((a) => a.name === "worker"), false);

    const all = discoverAllAgents({ cwd: projectDir, agentDir });
    assert.equal(all.find((a) => a.name === "worker")?.source, "project");
  });

  it("loads bundled role thinking and keeps lifecycle instructions out of planner body", () => {
    for (const [name, thinking] of Object.entries({ scout: "low", worker: "medium", reviewer: "high", planner: "high" })) {
      const def = loadAgentDefinition(name, { cwd: projectDir, agentDir });
      assert.equal(def?.thinking, thinking);
      assert.equal(def?.mode, name === "planner" ? "interactive" : undefined);
      assert.equal(Object.hasOwn(def ?? {}, "task"), false);
      if (name === "planner") assert.doesNotMatch(def?.body ?? "", /\/rex-done|rex_agent_done/);
    }
  });

  it("isolates invalid role files, bad restriction booleans, and non-directory agent paths", () => {
    writeFileSync(
      join(projectDir, ".pi", "agents", "broken-mode.md"),
      "---\nname: broken-mode\nmode: forever\n---\nBody\n",
    );
    writeFileSync(
      join(projectDir, ".pi", "agents", "scout.md"),
      "---\nname: scout\nmode: specialist\n---\nBroken override\n",
    );
    writeFileSync(
      join(projectDir, ".pi", "agents", "bad-bool.md"),
      "---\nname: bad-bool\ndisable-model-invocation: ture\n---\nBody\n",
    );
    writeFileSync(
      join(projectDir, ".pi", "agents", "bad-spawn.md"),
      "---\nname: bad-spawn\nspawning: false # trailing\n---\nBody\n",
    );
    writeFileSync(
      join(projectDir, ".pi", "agents", "blank-restrict.md"),
      "---\nname: blank-restrict\ndisable-model-invocation:\n---\nBody\n",
    );

    const catalog = inspectAgentCatalog({ cwd: projectDir, agentDir });
    assert.equal(catalog.issues.length, 5);
    assert.ok(catalog.agents.some((a) => a.name === "worker"));
    assert.equal(catalog.agents.some((a) => a.name === "scout"), false);
    assert.equal(catalog.agents.some((a) => a.name === "bad-bool"), false);
    assert.equal(catalog.agents.some((a) => a.name === "bad-spawn"), false);
    assert.equal(catalog.agents.some((a) => a.name === "blank-restrict"), false);

    assert.equal(loadAgentDefinition("worker", { cwd: projectDir, agentDir })?.name, "worker");
    assert.throws(() => loadAgentDefinition("broken-mode", { cwd: projectDir, agentDir }), /Invalid mode "forever"/);
    assert.throws(() => loadAgentDefinition("scout", { cwd: projectDir, agentDir }), /Invalid mode "specialist"/);
    assert.throws(() => loadAgentDefinition("bad-bool", { cwd: projectDir, agentDir }), /Invalid boolean "ture"/);
    assert.throws(() => loadAgentDefinition("bad-spawn", { cwd: projectDir, agentDir }), /Invalid boolean/);
    assert.throws(() => loadAgentDefinition("blank-restrict", { cwd: projectDir, agentDir }), /Invalid boolean ""/);

    // A regular file standing where .pi/agents directory belongs becomes a CatalogIssue instead of crashing
    const badProject = join(rootDir, "bad-proj");
    mkdirSync(join(badProject, ".pi"), { recursive: true });
    writeFileSync(join(badProject, ".pi", "agents"), "not a dir");
    const badDirCatalog = inspectAgentCatalog({ cwd: badProject, agentDir });
    assert.equal(badDirCatalog.issues.length, 1);
    assert.match(badDirCatalog.issues[0].error, /Failed to read agents directory/);
    assert.ok(badDirCatalog.agents.some((a) => a.name === "scout"));
  });

  it("ignores role auto-exit and interactive frontmatter", () => {
    writeFileSync(
      join(projectDir, ".pi", "agents", "legacy.md"),
      "---\nname: legacy\nauto-exit: false\ninteractive: true\n---\nBody\n",
    );
    const def = loadAgentDefinition("legacy", { cwd: projectDir, agentDir });
    assert.equal(def?.mode, undefined);
    assert.equal(Object.hasOwn(def ?? {}, "autoExit"), false);
    assert.equal(Object.hasOwn(def ?? {}, "interactive"), false);
  });

  it("loads model and thinking and ignores obsolete task metadata", () => {
    writeFileSync(
      join(projectDir, ".pi", "agents", "custom.md"),
      "---\nname: custom\ntask: shipping\nmodel: test/pinned\nthinking: max\n---\nBody\n",
    );
    const def = loadAgentDefinition("custom", { cwd: projectDir, agentDir });
    assert.equal(def?.model, "test/pinned");
    assert.equal(def?.thinking, "max");
    assert.equal(Object.hasOwn(def ?? {}, "task"), false);
  });

  it("denies orchestration tools for spawning:false and trims explicit tool names", () => {
    const deniedAll = resolveDenyTools({ spawning: false });
    assert.deepEqual([...deniedAll], PARENT_ORCHESTRATION_TOOLS);
    assert.deepEqual([...deniedAll], ["rex_agent", "rex_agent_list", "rex_agent_stop", "rex_worktree_remove"]);

    const denied = resolveDenyTools({ denyTools: " subagent, rex_worktree_remove, , custom_tool " });
    assert.deepEqual([...denied], ["subagent", "rex_worktree_remove", "custom_tool"]);
  });

  it("round-trips launch policy sidecar, fails closed when corrupted, and respects session byte offsets", () => {
    const sessionDir = join(rootDir, "sessions");
    const childSession = allocateChildSessionFile({
      parentSessionDir: sessionDir,
      id: "c1",
    });
    assert.equal(dirname(childSession), sessionDir);

    const parentSession = join(sessionDir, "parent.jsonl");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(parentSession, [
      JSON.stringify({ type: "session", version: 3, id: "p1", cwd: projectDir }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: "Historical reply" } }),
      "",
    ].join("\n"));
    seedChildSessionFile({
      childSessionFile: childSession,
      sessionMode: "fork",
      parentSessionFile: parentSession,
      cwd: projectDir,
    });

    assert.equal(readSessionHeaderCwd(childSession), projectDir);
    const initialBytes = Buffer.byteLength(readFileSync(childSession, "utf8"), "utf8");
    assert.equal(findLastAssistantMessage(childSession, 0), "Historical reply");
    assert.equal(findLastAssistantMessage(childSession, initialBytes), null);

    assert.throws(() => readLaunchPolicy(childSession), /Missing launch policy sidecar/);

    writeLaunchPolicy(childSession, {
      tools: "read,bash,rex_agent_done,rex_agent_ping",
      denyTools: ["rex_agent"],
      worktree: false,
      agent: "scout",
      cwd: projectDir,
      mode: "interactive",
      disableModelInvocation: true,
    });

    const policy = readLaunchPolicy(childSession);
    assert.equal(policy.owner, "pi-rex-agents");
    assert.deepEqual(policy.denyTools, ["rex_agent"]);
    assert.equal(policy.cwd, projectDir);
    assert.equal(policy.mode, "interactive");
    assert.equal(policy.disableModelInvocation, true);

    writeFileSync(getLaunchPolicyPath(childSession), JSON.stringify({ ...policy, spawningDenied: true }));
    assert.equal(readLaunchPolicy(childSession).agent, "scout");

    writeFileSync(getLaunchPolicyPath(childSession), JSON.stringify({ ...policy, denyTools: null }));
    assert.throws(() => readLaunchPolicy(childSession), /Invalid denyTools field/);
  });

  it("refuses fork seeding when parent session transcript is missing, empty, or lacks a session header", () => {
    const childSession = join(rootDir, "sessions", "forked.jsonl");
    assert.throws(
      () =>
        seedChildSessionFile({
          childSessionFile: childSession,
          sessionMode: "fork",
          parentSessionFile: join(rootDir, "missing-parent.jsonl"),
          cwd: projectDir,
        }),
      /parent session transcript is unavailable/,
    );

    const emptyParent = join(rootDir, "empty-parent.jsonl");
    writeFileSync(emptyParent, "\n  \n");
    assert.throws(
      () =>
        seedChildSessionFile({
          childSessionFile: childSession,
          sessionMode: "fork",
          parentSessionFile: emptyParent,
          cwd: projectDir,
        }),
      /parent session transcript is empty/,
    );

    const invalidHeaderParent = join(rootDir, "invalid-parent.jsonl");
    writeFileSync(invalidHeaderParent, JSON.stringify({ type: "message" }) + "\n");
    assert.throws(
      () =>
        seedChildSessionFile({
          childSessionFile: childSession,
          sessionMode: "fork",
          parentSessionFile: invalidHeaderParent,
          cwd: projectDir,
        }),
      /invalid header/,
    );
  });
});
