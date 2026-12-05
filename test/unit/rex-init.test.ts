import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getRexAgentsConfigPath, loadRexAgentsConfig, type RexAgentsConfig } from "../../src/core/config.ts";
import type { RunnerDependencies } from "../../src/core/runtime.ts";
import { registerRexCommands } from "../../src/extension/commands.ts";

const MODELS = [{ provider: "acme", id: "plain" }, { provider: "acme", id: "other" }];
const APPROVE = "Approve & Write rex-agents/config.json";
const PARENT = "Use parent model";

function initUi(agentDir: string) {
  const prompts: { title: string; options: string[] }[] = [];
  const notices: { text: string; level: string }[] = [];
  const answers: Array<string | undefined> = [];
  const updates: RexAgentsConfig[] = [];
  let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const pi = {
    registerCommand(name: string, command: { handler: typeof handler }) {
      if (name === "rex-init") handler = command.handler;
    },
  };
  registerRexCommands({
    pi: pi as unknown as ExtensionAPI,
    deps: {} as RunnerDependencies,
    agentDir,
    refreshConfig() {},
    configFile: () => loadRexAgentsConfig({ agentDir }),
    onConfigUpdated: (config) => { updates.push(config); },
  });
  assert.ok(handler);
  const run = handler;
  return {
    prompts, notices, answers, updates,
    run({ hasUI = true, models = MODELS } = {}) {
      const ctx = {
        cwd: agentDir, hasUI,
        modelRegistry: { getAvailable: () => models },
        ui: {
          select: async (title: string, options: string[]) => {
            prompts.push({ title, options });
            return answers.shift();
          },
          notify: (text: string, level: string) => { notices.push({ text, level }); },
        },
      } as unknown as ExtensionCommandContext;
      return run("", ctx);
    },
  };
}

describe("/rex-init", () => {
  let agentDir: string;
  let path: string;
  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "rex-init-"));
    path = getRexAgentsConfigPath(agentDir);
  });
  afterEach(() => { rmSync(agentDir, { recursive: true, force: true }); });

  it("selects a model per visible role, then saves and adopts approved preferences", async () => {
    mkdirSync(join(agentDir, "agents"));
    writeFileSync(join(agentDir, "agents", "extra.md"), "---\nname: extra\nmodel: local/pinned\n---\nBody");
    writeFileSync(join(agentDir, "agents", "worker.md"), "---\nname: worker\ndisable-model-invocation: true\n---\nHidden");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ custom: true, models: { planner: "old/model" } }));

    const ui = initUi(agentDir);
    ui.answers.push("acme/plain", PARENT, "acme/other", "acme/plain", APPROVE);
    await ui.run({ models: [...MODELS, MODELS[0]] });
    assert.deepEqual(ui.prompts.slice(0, -1).map((prompt) => prompt.title), [
      "Choose a model for extra", "Choose a model for planner", "Choose a model for reviewer", "Choose a model for scout",
    ]);
    for (const prompt of ui.prompts.slice(0, -1)) {
      assert.deepEqual(prompt.options, ["acme/plain", "acme/other", PARENT, "Cancel"]);
    }
    assert.deepEqual(ui.prompts.at(-1)?.options, ["Cancel (keep unchanged)", APPROVE]);
    assert.match(ui.prompts.at(-1)?.title ?? "", /extra → acme\/plain \(role frontmatter pins local\/pinned\)/);
    assert.match(ui.prompts.at(-1)?.title ?? "", /planner → Use parent model/);
    const models = { extra: "acme/plain", reviewer: "acme/other", scout: "acme/plain" };
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { custom: true, models });
    assert.equal(ui.updates.length, 1);
    assert.deepEqual(ui.updates[0].models, models);
    assert.ok(ui.notices[0].text.includes(path));
    assert.match(ui.notices[0].text, /scout → acme\/plain/);
  });

  it("cancels during role selection or final approval and leaves the file unchanged", async () => {
    mkdirSync(dirname(path), { recursive: true });
    const before = '{ "custom" : 1 }\n';
    writeFileSync(path, before);
    for (const choices of [["Cancel"], [PARENT, PARENT, PARENT, PARENT, "Cancel (keep unchanged)"], [undefined]]) {
      const ui = initUi(agentDir);
      ui.answers.push(...choices);
      await ui.run();
      assert.deepEqual(ui.updates, []);
      assert.equal(readFileSync(path, "utf8"), before);
      assert.match(ui.notices[0].text, /Config unchanged/);
    }
  });

  it("requires interactive approval and an authenticated catalog", async () => {
    const ui = initUi(agentDir);
    await ui.run({ hasUI: false });
    await ui.run({ models: [] });
    assert.deepEqual(ui.prompts, []);
    assert.deepEqual(ui.updates, []);
    assert.equal(existsSync(path), false);
    assert.match(ui.notices[0].text, /interactive UI/);
    assert.match(ui.notices[1].text, /No authenticated models/);
  });
});
