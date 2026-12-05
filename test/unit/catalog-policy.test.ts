import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  PARENT_ORCHESTRATION_TOOLS,
  discoverAllAgents,
  discoverVisibleAgents,
  loadAgentDefinition,
  resolveDenyTools,
} from "../../src/core/catalog.ts";
import {
  allocateChildSessionFile,
  getLaunchPolicyPath,
  readLaunchPolicy,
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

    // Project-local hidden worker overrides bundled worker and stays hidden from visible list
    const visible = discoverVisibleAgents({ cwd: projectDir, agentDir });
    assert.equal(visible.some((a) => a.name === "worker"), false);

    const all = discoverAllAgents({ cwd: projectDir, agentDir });
    assert.equal(all.find((a) => a.name === "worker")?.source, "project");
  });

  it("loads bundled role thinking and planner's interactive finish instructions", () => {
    for (const [name, thinking] of Object.entries({ scout: "low", worker: "medium", reviewer: "high", planner: "high" })) {
      const def = loadAgentDefinition(name, { cwd: projectDir, agentDir });
      assert.equal(def?.thinking, thinking);
      assert.equal(def?.mode, name === "planner" ? "interactive" : undefined);
      assert.equal(Object.hasOwn(def ?? {}, "task"), false);
      if (name === "planner") assert.match(def?.body ?? "", /\/rex-done.*rex_agent_done/);
    }
  });

  it("rejects an unknown mode in role frontmatter", () => {
    writeFileSync(
      join(projectDir, ".pi", "agents", "broken-mode.md"),
      "---\nname: broken-mode\nmode: forever\n---\nBody\n",
    );
    assert.throws(
      () => loadAgentDefinition("broken-mode", { cwd: projectDir, agentDir }),
      /Invalid mode "forever"/,
    );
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

  it("round-trips launch policy sidecar and fails closed when missing or corrupted", () => {
    const sessionDir = join(rootDir, "sessions");
    const childSession = allocateChildSessionFile({
      parentSessionDir: sessionDir,
      id: "c1",
    });
    assert.equal(dirname(childSession), sessionDir);

    const parentSession = join(sessionDir, "parent.jsonl");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(parentSession, JSON.stringify({ type: "session", version: 3, id: "p1" }) + "\n");
    seedChildSessionFile({
      childSessionFile: childSession,
      sessionMode: "lineage-only",
      parentSessionFile: parentSession,
      cwd: projectDir,
    });

    assert.throws(() => readLaunchPolicy(childSession), /Missing launch policy sidecar/);

    writeLaunchPolicy(childSession, {
      tools: "read,bash,rex_agent_done,rex_agent_ping",
      denyTools: ["rex_agent"],
      spawningDenied: true,
      worktree: false,
      agent: "scout",
    });

    const policy = readLaunchPolicy(childSession);
    assert.equal(policy.owner, "pi-rex-agents");
    assert.equal(policy.spawningDenied, true);
    assert.deepEqual(policy.denyTools, ["rex_agent"]);
    writeFileSync(getLaunchPolicyPath(childSession), JSON.stringify({ ...policy, denyTools: null }));
    assert.throws(() => readLaunchPolicy(childSession), /Invalid denyTools field/);
  });
});
