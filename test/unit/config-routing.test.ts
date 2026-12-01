import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  getOutcomeLedgerPath,
  getRexAgentsConfigPath,
  loadRexAgentsConfig,
  readHerdrImportableConfig,
  writeTaskModelsConfig,
} from "../../src/core/config.ts";
import { appendOutcomeLedger, resolveRuntimePlans } from "../../src/core/routing.ts";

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
