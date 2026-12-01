import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getRexAgentsConfigPath, loadRexAgentsConfig } from "../../src/core/config.ts";
import type { RunnerDependencies } from "../../src/core/runner.ts";
import { registerRexCommands } from "../../src/extension/commands.ts";

const examplePath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "config.json.example");

type Prompt = { title: string; options: string[] };

function seedConfig(agentDir: string, text: string): string {
  const path = getRexAgentsConfigPath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function seedHerdr(agentDir: string, body: unknown): void {
  const dir = join(agentDir, "herdr-agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(body));
}

function harness(agentDir: string) {
  const prompts: Prompt[] = [];
  const notices: string[] = [];
  const answers: Array<string | undefined> = [];
  let active = ["rex_agent"];
  let description = "";
  let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;

  const pi = {
    registerCommand(name: string, command: { description?: string; handler: typeof handler }) {
      if (name !== "rex-init") return;
      description = command.description ?? "";
      handler = command.handler;
    },
    getActiveTools() {
      return [...active];
    },
    setActiveTools(next: string[]) {
      active = [...next];
    },
    getThinkingLevel() {
      return "medium" as const;
    },
  };

  registerRexCommands({
    pi: pi as unknown as ExtensionAPI,
    deps: {} as RunnerDependencies,
    config: loadRexAgentsConfig({ agentDir, examplePath }).config,
    examplePath,
    agentDir,
    refreshConfig() {},
    configFile() {
      return loadRexAgentsConfig({ agentDir, examplePath });
    },
    onConfigUpdated() {},
  });

  if (!handler) throw new Error("rex-init was not registered");
  const runInit = handler;

  return {
    prompts,
    notices,
    answers,
    description,
    active: () => [...active],
    run(args: string, models: Array<{ provider: string; id: string }>) {
      const ctx = {
        cwd: agentDir,
        hasUI: true,
        model: { provider: "acme", id: "parent" },
        modelRegistry: { getAvailable: () => models },
        ui: {
          select: async (title: string, options: string[]) => {
            prompts.push({ title, options });
            return answers.shift();
          },
          notify: (message: string) => {
            notices.push(message);
          },
        },
      } as unknown as ExtensionCommandContext;
      return runInit(args, ctx);
    },
  };
}

const MODELS = [
  { provider: "acme", id: "plain" },
  { provider: "acme", id: "other" },
];

describe("/rex-init", { concurrency: false }, () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "rex-init-"));
  });

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("cancel leaves the config file and the active tool list unchanged", async () => {
    const path = seedConfig(agentDir, '{"customUserFlag":"keep-me"}\n');
    const before = readFileSync(path, "utf8");
    const ui = harness(agentDir);
    ui.answers.push("Cancel");
    await ui.run("prefer claude for review", MODELS);

    assert.equal(readFileSync(path, "utf8"), before);
    assert.deepEqual(ui.active(), ["rex_agent"]);
    assert.equal(ui.prompts[0]?.title.includes("prefer claude"), false);
    assert.equal(ui.prompts[0]?.title.includes("Draft task model"), false);
    assert.match(ui.description, /--draft/);
    assert.doesNotMatch(ui.description, /preference/);
  });

  it("asks to import a herdr file before drafting categories", async () => {
    seedHerdr(agentDir, {
      models: {
        tasks: {
          coding: ["deepseek/deepseek-v4-pro"],
          recon: ["deepseek/deepseek-flash"],
        },
        tasksThinking: { coding: "high", recon: "low" },
      },
    });
    const path = seedConfig(agentDir, '{"customUserFlag":"keep-me"}\n');
    const before = readFileSync(path, "utf8");
    const ui = harness(agentDir);
    ui.answers.push("Cancel (keep unchanged)");
    await ui.run("prefer claude for review", [
      { provider: "deepseek", id: "deepseek-v4-pro" },
      { provider: "deepseek", id: "deepseek-flash" },
    ]);

    assert.match(ui.prompts[0]?.title ?? "", /^Import settings from /);
    assert.equal((ui.prompts[0]?.title ?? "").includes("Draft task model"), false);
    assert.equal((ui.prompts[0]?.title ?? "").includes("prefer claude"), false);
    assert.equal(readFileSync(path, "utf8"), before);
    assert.deepEqual(ui.active(), ["rex_agent"]);
  });

  it("reports scout and worker models after a write", async () => {
    const ui = harness(agentDir);
    ui.answers.push(
      "acme/plain",
      "acme/other",
      "acme/plain",
      "acme/other",
      "Skip",
      "Skip",
      "Approve & Write rex-agents/config.json",
    );
    await ui.run("", MODELS);

    const notice = ui.notices.join("\n");
    assert.match(notice, /scout → acme\/plain \(authenticated\)/);
    assert.match(notice, /worker → acme\/plain \(authenticated\)/);
    assert.match(ui.prompts.at(-1)?.title ?? "", /scout → acme\/plain \(authenticated\)/);
    assert.match(ui.prompts.at(-1)?.title ?? "", /worker → acme\/plain \(authenticated\)/);
    assert.deepEqual(ui.active(), ["rex_agent"]);

    const saved = loadRexAgentsConfig({ agentDir, examplePath });
    assert.deepEqual(saved.config.models.tasks.coding, ["acme/plain"]);
    assert.deepEqual(saved.config.models.tasks.recon, ["acme/plain"]);
    assert.deepEqual(saved.config.models.tasks.review, ["acme/other"]);
    assert.equal(saved.config.models.tasks.qa, undefined);
    assert.equal(saved.config.models.tasks.docs, undefined);
    assert.equal(saved.config.models.tasksThinking.coding, "medium");
    assert.equal(saved.config.models.tasksThinking.recon, "low");
  });

  it("enables rex_agent_write_models only when the user lets the model draft", async () => {
    const ui = harness(agentDir);
    ui.answers.push("Let the model draft");
    await ui.run("", MODELS);

    assert.deepEqual(ui.active(), ["rex_agent", "rex_agent_write_models"]);
    assert.equal(existsSync(getRexAgentsConfigPath(agentDir)), false);
    assert.match(ui.notices.join("\n"), /Nothing was written/);
  });

  it("category cancel writes nothing and leaves the tool list unchanged", async () => {
    const ui = harness(agentDir);
    ui.answers.push("acme/plain", "Cancel");
    await ui.run("", MODELS);

    assert.equal(existsSync(getRexAgentsConfigPath(agentDir)), false);
    assert.deepEqual(ui.active(), ["rex_agent"]);
  });

  it("skips the herdr import when --draft is set", async () => {
    seedHerdr(agentDir, {
      models: {
        tasks: { coding: ["deepseek/deepseek-v4-pro"] },
        tasksThinking: { coding: "high" },
      },
    });
    const ui = harness(agentDir);
    ui.answers.push("Cancel");
    await ui.run("--draft prefer claude", MODELS);

    assert.equal(ui.prompts[0]?.title, "Choose an authenticated model for coding");
    assert.equal(ui.prompts[0]?.title.includes("Import settings from"), false);
    assert.equal(ui.prompts[0]?.title.includes("prefer claude"), false);
    assert.deepEqual(ui.active(), ["rex_agent"]);
    assert.equal(existsSync(getRexAgentsConfigPath(agentDir)), false);
  });

  it("does not enable the write tool when no model is authenticated", async () => {
    const ui = harness(agentDir);
    await ui.run("", []);

    assert.equal(ui.prompts.length, 0);
    assert.deepEqual(ui.active(), ["rex_agent"]);
    assert.match(ui.notices.join("\n"), /No authenticated models/);
    assert.equal(existsSync(getRexAgentsConfigPath(agentDir)), false);
  });

  it("marks an imported model that is missing from the catalog", async () => {
    seedHerdr(agentDir, {
      models: {
        tasks: {
          coding: ["missing/model"],
          review: ["acme/other"],
          recon: ["acme/plain"],
          architecture: ["acme/other"],
        },
        tasksThinking: {
          coding: "medium",
          review: "high",
          recon: "low",
          architecture: "high",
        },
      },
    });
    const ui = harness(agentDir);
    ui.answers.push("Approve & Write rex-agents/config.json");
    await ui.run("", MODELS);

    const notice = ui.notices.join("\n");
    assert.match(ui.prompts[0]?.title ?? "", /^Import settings from /);
    assert.match(notice, /scout → acme\/plain \(authenticated\)/);
    assert.match(notice, /worker → missing\/model \(not authenticated\)/);
    assert.deepEqual(ui.active(), ["rex_agent"]);
  });

  it("prints resume rules without writing config or enabling the tool", async () => {
    const ui = harness(agentDir);
    await ui.run("--resume-rules", []);

    assert.equal(ui.prompts.length, 0);
    assert.match(ui.notices.join("\n"), /~\/\.config\/rex\/init\.lua/);
    assert.match(ui.notices.join("\n"), /rex\.set/);
    assert.deepEqual(ui.active(), ["rex_agent"]);
    assert.equal(existsSync(getRexAgentsConfigPath(agentDir)), false);
  });
});
