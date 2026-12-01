import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  PARENT_ORCHESTRATION_TOOLS,
  discoverAllAgents,
  discoverVisibleAgents,
  loadAgentDefinition,
  resolveDenyTools,
  resolveEffectiveAutoExit,
  resolveEffectiveInteractive,
} from "../../src/core/catalog.ts";
import {
  allocateChildSessionFile,
  readLaunchPolicy,
  seedChildSessionFile,
  writeLaunchPolicy,
} from "../../src/core/session.ts";

describe("Catalog precedence, legacy alias mapping & session launch policy", () => {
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

  it("binds bundled roles to recon, coding, review, and architecture", () => {
    const expected = {
      scout: "recon",
      worker: "coding",
      reviewer: "review",
      planner: "architecture",
    } as const;
    for (const [name, task] of Object.entries(expected)) {
      const def = loadAgentDefinition(name, { cwd: projectDir, agentDir });
      assert.equal(def?.task, task);
    }
  });

  it("rejects an unknown task category in role frontmatter", () => {
    writeFileSync(
      join(projectDir, ".pi", "agents", "broken.md"),
      "---\nname: broken\ntask: shipping\n---\nBody\n",
    );
    assert.throws(
      () => loadAgentDefinition("broken", { cwd: projectDir, agentDir }),
      /Unknown task category "shipping"/,
    );
  });

  it("maps spawning:false and legacy subagent* deny-tools aliases to rex_agent* names", () => {
    const deniedAll = resolveDenyTools({ spawning: false });
    for (const tool of PARENT_ORCHESTRATION_TOOLS) {
      assert.equal(deniedAll.has(tool), true);
    }

    const deniedAliases = resolveDenyTools({
      denyTools: "subagent, subagent_resume, worktree_remove, custom_tool",
    });
    assert.equal(deniedAliases.has("rex_agent"), true);
    assert.equal(deniedAliases.has("rex_agent_resume"), true);
    assert.equal(deniedAliases.has("rex_worktree_remove"), true);
    assert.equal(deniedAliases.has("custom_tool"), true);

    assert.equal(
      resolveEffectiveInteractive({
        agentDefs: { autoExit: true },
        effectiveAutoExit: resolveEffectiveAutoExit({ agentDefs: { autoExit: true } }),
      }),
      false,
    );
    assert.equal(
      resolveEffectiveInteractive({
        agentDefs: { autoExit: false },
        effectiveAutoExit: false,
      }),
      true,
    );
  });

  it("round-trips launch policy sidecar and fails closed when missing or corrupted", () => {
    const sessionDir = join(rootDir, "sessions");
    const childSession = allocateChildSessionFile({
      parentSessionDir: sessionDir,
      separateChildSessions: true,
      id: "c1",
    });
    assert.ok(childSession.includes(`${join(sessionDir, "rex-agents")}`));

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
  });
});
