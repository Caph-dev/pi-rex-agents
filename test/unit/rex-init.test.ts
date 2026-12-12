import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
  let onSelectHook: ((index: number) => void) | undefined;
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
    setOnSelect(fn: (index: number) => void) { onSelectHook = fn; },
    run({ hasUI = true, models = MODELS } = {}) {
      const ctx = {
        cwd: agentDir, hasUI,
        modelRegistry: { getAvailable: () => models },
        ui: {
          select: async (title: string, options: string[]) => {
            const idx = prompts.length;
            prompts.push({ title, options });
            onSelectHook?.(idx);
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

  it("skips frontmatter-pinned roles, preserves thinking, unknown nested keys, and hidden roles", async () => {
    mkdirSync(join(agentDir, "agents"));
    writeFileSync(join(agentDir, "agents", "extra.md"), "---\nname: extra\nmodel: local/pinned\n---\nBody");
    writeFileSync(join(agentDir, "agents", "worker.md"), "---\nname: worker\ndisable-model-invocation: true\n---\nHidden");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      custom: true,
      models: {
        planner: { model: "old/planner", thinking: "max", nestedUnknown: "keep-me" },
        reviewer: { model: "acme/plain", thinking: "high", extraFlag: 42 },
        worker: { model: "hidden/worker", thinking: "medium" },
      },
    }));

    const ui = initUi(agentDir);
    ui.answers.push(
      PARENT,                                               // planner: drop model, keep thinking + nestedUnknown
      "acme/other",                                         // reviewer: change model, keep thinking + extraFlag
      "acme/plain",                                         // scout: new model
      APPROVE,
    );
    await ui.run({ models: [...MODELS, MODELS[0]] });

    assert.deepEqual(ui.prompts.slice(0, -1).map((prompt) => prompt.title), [
      "Choose a model for planner",
      "Choose a model for reviewer",
      "Choose a model for scout",
    ]);
    assert.equal(ui.prompts[0].options[0], "Keep current (old/planner, thinking=max)");
    assert.equal(ui.prompts[1].options[0], "Keep current (acme/plain, thinking=high)");
    assert.deepEqual(ui.prompts[2].options, ["acme/plain", "acme/other", PARENT, "Cancel"]);
    assert.deepEqual(ui.prompts.at(-1)?.options, ["Cancel (keep unchanged)", APPROVE]);
    assert.match(ui.prompts.at(-1)?.title ?? "", /extra → local\/pinned \(pinned in role frontmatter; unchanged\)/);

    // Raw file preserves unknown nested keys inside models.*
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
      custom: true,
      models: {
        planner: { thinking: "max", nestedUnknown: "keep-me" },
        reviewer: { model: "acme/other", thinking: "high", extraFlag: 42 },
        worker: { model: "hidden/worker", thinking: "medium" },
        scout: "acme/plain",
      },
    });
    assert.equal(ui.updates.length, 1);
  });

  it("refuses to overwrite when config file changes concurrently while /rex-init is open", async () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ models: { scout: "acme/plain" } }));
    const ui = initUi(agentDir);
    const concurrentBody = JSON.stringify({ models: { scout: "acme/other", customExternal: "acme/plain" } }, null, 2);
    ui.setOnSelect((idx) => {
      if (idx === 1) {
        writeFileSync(path, concurrentBody);
        const later = new Date(Date.now() + 10_000);
        utimesSync(path, later, later);
      }
    });
    ui.answers.push(PARENT, PARENT, "Keep current (acme/plain)", PARENT, APPROVE);
    await ui.run();

    assert.equal(ui.updates.length, 0);
    assert.match(ui.notices.at(-1)?.text ?? "", /changed on disk while \/rex-init was open/);
    assert.equal(readFileSync(path, "utf8"), concurrentBody);
  });

  it("supports Keep current without altering existing model preferences or unknown keys", async () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ models: { scout: { model: "acme/plain", thinking: "low", customFlag: true } } }));
    const ui = initUi(agentDir);
    ui.answers.push(
      PARENT,
      PARENT,
      "Keep current (acme/plain, thinking=low)",
      PARENT,
      APPROVE,
    );
    await ui.run();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
      models: { scout: { model: "acme/plain", thinking: "low", customFlag: true } },
    });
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

  it("requires interactive approval, valid existing config, and an authenticated catalog", async () => {
    const ui = initUi(agentDir);
    await ui.run({ hasUI: false });
    await ui.run({ models: [] });
    assert.deepEqual(ui.prompts, []);
    assert.deepEqual(ui.updates, []);
    assert.equal(existsSync(path), false);
    assert.match(ui.notices[0].text, /interactive UI/);
    assert.match(ui.notices[1].text, /No authenticated models/);

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ broken");
    await ui.run();
    assert.match(ui.notices[2].text, /Cannot update config/);
    assert.equal(readFileSync(path, "utf8"), "{ broken");
  });
});
