import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  defaultRexAgentsConfig, getRexAgentsConfigPath, loadRexAgentsConfig, parseRexAgentsConfig, writeRoleModelsConfig,
  type ThinkingLevel,
} from "../../src/core/config.ts";
import { resolveModelPlan } from "../../src/core/routing.ts";

describe("Role model config", () => {
  let agentDir: string;
  beforeEach(() => { agentDir = mkdtempSync(join(tmpdir(), "rex-config-")); });
  afterEach(() => { rmSync(agentDir, { recursive: true, force: true }); });

  it("parses the minimal example cleanly, uses maxDepth 2, and leaves a missing config directory absent", () => {
    const defaults = defaultRexAgentsConfig();
    assert.equal(defaults.spawning.maxDepth, 2);
    assert.deepEqual(defaults.warnings, []);
    const example = JSON.parse(readFileSync(new URL("../../config.json.example", import.meta.url), "utf8"));
    assert.deepEqual(Object.keys(example), ["models"]);
    const parsedExample = parseRexAgentsConfig(example, "config.json.example");
    assert.deepEqual(parsedExample.warnings, []);
    assert.ok(Object.keys(parsedExample.models).length >= 1);

    const path = getRexAgentsConfigPath(agentDir);
    assert.deepEqual(loadRexAgentsConfig({ agentDir }), { path, mtimeMs: null, error: null, config: defaultRexAgentsConfig() });
    assert.equal(existsSync(dirname(path)), false);
  });

  it("writes only models on first save and preserves unrelated raw keys on update", () => {
    const models = { scout: "test/fast", worker: { model: "test/code", thinking: "high" }, planner: { thinking: "max" } } as const;
    const { path, config } = writeRoleModelsConfig({ agentDir, models });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { models });
    assert.deepEqual(config.models, models);
    const other = { custom: { flag: true }, panes: { mode: "tab", futureFlag: false } };
    writeFileSync(path, JSON.stringify({ ...other, models }));
    const updated = writeRoleModelsConfig({ agentDir, models: { worker: "test/other" } });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...other, models: { worker: "test/other" } });
    assert.deepEqual(updated.config.warnings, [
      `Unknown config key "custom" in ${path}`,
      `Unknown config key "panes.futureFlag" in ${path}`,
    ]);
    assert.deepEqual(loadRexAgentsConfig({ agentDir }).config, updated.config);
    assert.deepEqual(readdirSync(dirname(path)), ["config.json"]);
  });

  it("leaves existing bytes alone on malformed input or invalid preferences", () => {
    const { path } = writeRoleModelsConfig({ agentDir, models: { scout: "test/fast" } });
    const before = readFileSync(path, "utf8");
    assert.throws(() => writeRoleModelsConfig({ agentDir, models: { worker: { thinking: "extreme" as ThinkingLevel } } }), /models\.worker\.thinking/);
    assert.equal(readFileSync(path, "utf8"), before);
    writeFileSync(path, "{ bad JSON");
    assert.throws(() => writeRoleModelsConfig({ agentDir, models: {} }), /Malformed JSON/);
    assert.equal(readFileSync(path, "utf8"), "{ bad JSON");
    assert.deepEqual(readdirSync(dirname(path)), ["config.json"]);
  });
});

describe("resolveModelPlan", () => {
  const base = {
    agentName: "worker",
    configModels: { worker: { model: "config/worker", thinking: "high" } },
    parentModel: "parent/base",
    parentThinking: "medium",
  } as const;

  it("resolves one model from explicit, frontmatter, configured role, or parent in order", () => {
    assert.deepEqual(resolveModelPlan({ ...base, explicitModel: " explicit/model/version ", agentModel: "role/pinned" }), {
      model: "explicit/model/version", provider: "explicit", modelId: "model/version", thinking: "high", source: "explicit",
    });
    const frontmatter = resolveModelPlan({ ...base, explicitModel: " ", agentModel: " role/pinned " });
    assert.equal(frontmatter.model, "role/pinned");
    assert.equal(frontmatter.source, "agent-frontmatter");
    const configured = resolveModelPlan({ ...base, agentModel: " " });
    assert.equal(configured.model, "config/worker");
    assert.equal(configured.source, "config-role");
    assert.equal(resolveModelPlan({ ...base, configModels: { worker: "config/short" } }).model, "config/short");
    const parent = resolveModelPlan({
      ...base, agentName: "scout", configModels: { ...base.configModels, default: "config/default" },
    });
    assert.equal(parent.model, "parent/base");
    assert.equal(parent.source, "parent");
    assert.throws(() => resolveModelPlan({ ...base, agentName: undefined, parentModel: undefined }), /Unable to determine a model/);
  });

  it("resolves thinking independently and clamps only inherited thinking on non-reasoning models", () => {
    assert.equal(resolveModelPlan({ ...base, explicitThinking: "low", agentThinking: "minimal" }).thinking, "low");
    assert.equal(resolveModelPlan({ ...base, agentThinking: "minimal" }).thinking, "high");
    assert.equal(resolveModelPlan({ ...base, configModels: {}, agentThinking: "minimal" }).thinking, "minimal");
    assert.equal(resolveModelPlan({ ...base, configModels: {}, agentThinking: "invalid" }).thinking, "medium");
    const options = {
      ...base,
      configModels: { worker: { thinking: "max" } },
      authenticatedModels: [{ provider: "parent", id: "base", fullId: "parent/base", reasoning: false }],
    } as const;
    assert.equal(resolveModelPlan({ ...options, authenticatedModels: [] }).thinking, "max");
    assert.equal(resolveModelPlan(options).thinking, "off");
    assert.equal(resolveModelPlan({ ...options, explicitThinking: "xhigh" }).thinking, "xhigh");
  });
});
