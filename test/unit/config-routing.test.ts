import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadAgentDefinition } from "../../src/core/catalog.ts";
import {
  TASK_CATEGORIES,
  getOutcomeLedgerPath,
  getRexAgentsConfigPath,
  loadRexAgentsConfig,
  readHerdrImportableConfig,
  writeTaskModelsConfig,
  type ModelConfig,
  type TaskCategory,
} from "../../src/core/config.ts";
import { appendOutcomeLedger, resolveRuntimePlans } from "../../src/core/routing.ts";
import { buildRexPlanPrompt } from "../../src/extension/plan-prompt.ts";

describe("Config loading, herdr import & task model routing", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "rex-config-test-"));
  });

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("loads defaults when config.json does not exist without creating files", () => {
    const cfg = loadRexAgentsConfig({ agentDir });
    assert.equal(cfg.panes.mode, "grouped");
    assert.equal(cfg.panes.maxPerTab, 4);
    assert.equal(cfg.behavior.closeOnDone, true);
    assert.equal(existsSync(getRexAgentsConfigPath(agentDir)), false);
  });

  it("throws explicitly on malformed JSON and preserves unknown keys on atomic write", () => {
    const cfgPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(cfgPath, "{ bad json");
    assert.throws(() => loadRexAgentsConfig({ agentDir }), /Malformed JSON/);

    writeFileSync(
      cfgPath,
      JSON.stringify({ status: { enabled: true }, customUserFlag: "keep-me" }),
    );
    const saved = writeTaskModelsConfig({
      agentDir,
      tasks: { coding: ["provider/coder"] },
      tasksThinking: { coding: "high" },
    });
    assert.equal(saved.config.models.tasks.coding?.[0], "provider/coder");
    assert.equal(saved.config.warnings.length, 1);

    const disk = JSON.parse(readFileSync(cfgPath, "utf8"));
    assert.equal(disk.customUserFlag, "keep-me");
  });

  it("reads portable settings from existing herdr-agents/config.json", () => {
    const herdrDir = join(agentDir, "herdr-agents");
    mkdirSync(herdrDir, { recursive: true });
    writeFileSync(
      join(herdrDir, "config.json"),
      JSON.stringify({
        status: { enabled: true },
        models: {
          tasks: { recon: ["p/fast"], coding: ["p/mid", "p/alt"] },
          tasksThinking: { recon: "low", coding: "high" },
        },
        panes: { mode: "grouped", direction: "right", maxPerTab: 4 },
      }),
    );

    const imported = readHerdrImportableConfig(agentDir);
    assert.ok(imported);
    assert.deepEqual(imported.models.tasks?.coding, ["p/mid", "p/alt"]);
    assert.equal(imported.models.tasksThinking?.recon, "low");
    assert.equal(imported.panes?.maxPerTab, 4);
  });

  it("expands task:<category>, fallback lists, worktree single-candidate enforcement & thinking clamping", () => {
    const cfg = loadRexAgentsConfig({ agentDir });
    cfg.models.tasks.review = ["provA/non-reasoning", "provB/claude-opus"];
    cfg.models.tasksThinking.review = "high";

    const plans = resolveRuntimePlans({
      explicitModel: "TASK:review",
      modelConfig: cfg.models,
      parentThinking: "medium",
      authenticatedModels: [
        { provider: "provA", id: "non-reasoning", fullId: "provA/non-reasoning", reasoning: false },
        { provider: "provB", id: "claude-opus", fullId: "provB/claude-opus", reasoning: true },
      ],
    });

    assert.equal(plans.length, 2);
    assert.equal(plans[0].thinking, "off"); // clamped for non-reasoning model
    assert.equal(plans[1].thinking, "high");

    const wtPlans = resolveRuntimePlans({
      explicitModel: "task:review",
      modelConfig: cfg.models,
      parentThinking: "medium",
      isWorktree: true,
    });
    assert.equal(wtPlans.length, 1);

    assert.throws(
      () =>
        resolveRuntimePlans({
          explicitModel: "a/b, c/d",
          modelConfig: cfg.models,
          parentThinking: "medium",
          isWorktree: true,
        }),
      /Fallback model lists cannot be used with managed worktree/,
    );
  });

  it("selects one recon model for scout, the plan launch, and rex_agent", () => {
    const scout = loadAgentDefinition("scout", { cwd: agentDir, agentDir });
    assert.ok(scout);
    assert.equal(scout.task, "recon");
    assert.equal(scout.model, undefined);

    const prompt = buildRexPlanPrompt("map the loader");
    const reconLine = prompt.split("\n").find((line) => line.includes("**Recon**"));
    assert.ok(reconLine);
    assert.equal(reconLine.includes("agent: 'scout'"), true);
    const writtenModel = reconLine.match(/model:\s*['"]([^'"]+)['"]/);
    assert.equal(writtenModel, null);

    const modelConfig: ModelConfig = {
      agents: {},
      tasks: { recon: ["prov/recon-model"] },
      tasksThinking: { recon: "minimal" },
    };
    const surfaces = [
      { name: "/rex-agent scout", explicitModel: undefined as string | undefined },
      { name: "/rex-plan recon", explicitModel: writtenModel?.[1] },
      { name: "rex_agent scout", explicitModel: undefined as string | undefined },
    ];
    const selected = surfaces.map((surface) => {
      const plans = resolveRuntimePlans({
        explicitModel: surface.explicitModel,
        agentName: scout.name,
        agentModel: scout.model,
        agentThinking: scout.thinking,
        agentTask: scout.task,
        modelConfig,
        parentModel: "parent/other",
        parentThinking: "high",
      });
      return { name: surface.name, model: plans[0]?.model, thinking: plans[0]?.thinking };
    });
    assert.deepEqual(
      selected.map((item) => item.model),
      ["prov/recon-model", "prov/recon-model", "prov/recon-model"],
    );
    assert.deepEqual(
      selected.map((item) => item.thinking),
      ["minimal", "minimal", "minimal"],
    );
  });

  it("does not treat task:recon as a literal model id", () => {
    const modelConfig: ModelConfig = {
      agents: { scout: "task:recon" },
      tasks: { recon: ["prov/recon-model"] },
      tasksThinking: { recon: "low" },
    };
    const fromFrontmatter = resolveRuntimePlans({
      agentName: "scout",
      agentModel: "task:recon",
      modelConfig,
      parentModel: "parent/other",
      parentThinking: "high",
    });
    assert.equal(fromFrontmatter[0]?.model, "prov/recon-model");
    assert.equal(fromFrontmatter[0]?.thinking, "low");
    assert.notEqual(fromFrontmatter[0]?.model, "task:recon");

    const fromAgents = resolveRuntimePlans({
      agentName: "scout",
      modelConfig,
      parentModel: "parent/other",
      parentThinking: "high",
    });
    assert.equal(fromAgents[0]?.model, "prov/recon-model");
    assert.notEqual(fromAgents[0]?.model, "task:recon");
  });

  it("uses the parent model when a category has no configured models", () => {
    const modelConfig: ModelConfig = {
      agents: {},
      tasks: {},
      tasksThinking: { qa: "low", docs: "minimal" },
    };
    for (const category of ["qa", "docs"] as const satisfies readonly TaskCategory[]) {
      const plans = resolveRuntimePlans({
        explicitModel: `task:${category}`,
        modelConfig,
        parentModel: "parent/other",
        parentThinking: "high",
      });
      assert.equal(plans[0]?.model, "parent/other");
      assert.equal(plans[0]?.taskCategory, category);
    }
    assert.equal(
      resolveRuntimePlans({
        explicitModel: "task:qa",
        modelConfig,
        parentModel: "parent/other",
        parentThinking: "high",
      })[0]?.thinking,
      "low",
    );
    assert.equal(
      resolveRuntimePlans({
        explicitModel: "task:docs",
        modelConfig,
        parentModel: "parent/other",
        parentThinking: "high",
      })[0]?.thinking,
      "minimal",
    );
    for (const category of TASK_CATEGORIES) {
      const plans = resolveRuntimePlans({
        agentTask: category,
        modelConfig: { agents: {}, tasks: {}, tasksThinking: {} },
        parentModel: "parent/other",
        parentThinking: "medium",
      });
      assert.equal(plans[0]?.model, "parent/other");
    }
  });

  it("stops at a literal model before the role task category", () => {
    const plans = resolveRuntimePlans({
      agentModel: "literal/id",
      agentThinking: "low",
      agentTask: "recon",
      modelConfig: {
        agents: {},
        tasks: { recon: ["prov/recon-model"] },
        tasksThinking: { recon: "minimal" },
      },
      parentModel: "parent/other",
      parentThinking: "high",
    });
    assert.equal(plans[0]?.model, "literal/id");
    assert.equal(plans[0]?.thinking, "low");
    assert.equal(plans[0]?.taskCategory, undefined);
  });

  it("does not use models.default for resolution", () => {
    const plans = resolveRuntimePlans({
      modelConfig: {
        default: "default/hidden",
        agents: {},
        tasks: {},
        tasksThinking: {},
      },
      parentModel: "parent/other",
      parentThinking: "medium",
    });
    assert.equal(plans[0]?.model, "parent/other");
    assert.equal(plans[0]?.source, "parent");
  });

  it("writes outcome ledger entries as single-line JSONL", () => {
    appendOutcomeLedger(
      {
        ts: "2026-12-01T00:00:00.000Z",
        runId: "r1",
        name: "scout",
        model: "p/m",
        thinking: "low",
        source: "explicit",
        outcome: "completed",
        durationMs: 1200,
      },
      { enabled: true, agentDir },
    );
    const lines = readFileSync(getOutcomeLedgerPath(agentDir), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).runId, "r1");
  });
});
