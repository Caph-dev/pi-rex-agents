import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getOutcomeLedgerPath, getRexAgentsConfigPath, loadRexAgentsConfig, writeTaskModelsConfig } from "../../src/core/config.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";

type Hook = { event: string; handler: (...args: unknown[]) => void };
type ToolDef = {
  execute: (...args: unknown[]) => Promise<unknown>;
};
type CommandDef = {
  handler: (args: string, ctx: unknown) => Promise<void>;
};

describe("Config stays usable when the file is wrong", { concurrency: false }, () => {
  let agentDir: string;
  const previousDepth = process.env.PI_REX_AGENT_DEPTH;

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "rex-config-resilience-"));
    process.env.PI_REX_AGENT_DEPTH = "0";
  });

  afterEach(() => {
    if (previousDepth === undefined) delete process.env.PI_REX_AGENT_DEPTH;
    else process.env.PI_REX_AGENT_DEPTH = previousDepth;
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("loads defaults for malformed JSON and names the file", () => {
    const configPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(configPath, "{ bad json");

    const loaded = loadRexAgentsConfig({ agentDir });
    assert.equal(loaded.config.panes.mode, "grouped");
    assert.equal(loaded.config.outcomeLedger, true);
    assert.deepEqual(loaded.config.models.tasks, {});
    assert.equal(loaded.error?.includes(configPath), true);
    assert.match(loaded.error ?? "", /Malformed JSON/);

    const { hooks, commands, notices } = install(agentDir);
    assert.equal(commands.has("rex-doctor"), true);
    assert.equal(commands.has("rex-init"), true);
    fireSessionStart(hooks, notices);
    assert.equal(notices.some((text) => text.includes(configPath) && text.includes("Malformed JSON")), true);
    fireShutdown(hooks);
  });

  it("warns that panes.mdoe likely means mode", () => {
    const configPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ panes: { mdoe: "tab" } }));

    const loaded = loadRexAgentsConfig({ agentDir });
    assert.equal(loaded.error, null);
    assert.equal(loaded.config.panes.mode, "grouped");
    assert.match(loaded.config.warnings.join("\n"), /panes\.mdoe/);
    assert.match(loaded.config.warnings.join("\n"), /did you mean "mode"/);

    const { hooks, notices } = install(agentDir);
    fireSessionStart(hooks, notices);
    const shown = notices.join("\n");
    assert.match(shown, /panes\.mdoe/);
    assert.match(shown, /did you mean "mode"/);
    fireShutdown(hooks);
  });

  it("rereads a changed config file before launch and keeps the last good config", async () => {
    const configPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ panes: { mode: "split" } }));

    const seen: string[] = [];
    const surface = {
      allowOutsideRex: true,
      resumeWorktrees: true,
      async launchSurface(_options: unknown, panes: { mode: string }) {
        seen.push(panes.mode);
        throw new Error(`saw ${panes.mode}`);
      },
    };
    const { tools, hooks } = install(agentDir, surface);
    const tool = tools.get("rex_agent");
    assert.ok(tool);
    const ctx = {
      cwd: agentDir,
      model: { provider: "test", id: "parent" },
      hasUI: true,
      ui: { notify() {}, setWidget() {} },
      sessionManager: {
        getSessionFile: () => join(agentDir, "parent.jsonl"),
        getSessionId: () => "parent-session",
      },
    };

    await assert.rejects(
      () => tool.execute("call-1", { name: "scout", task: "ping" }, undefined, undefined, ctx),
      /saw split/,
    );

    writeFileSync(configPath, JSON.stringify({ panes: { mode: "tab" } }));
    touch(configPath, 10);
    await assert.rejects(
      () => tool.execute("call-2", { name: "scout", task: "ping" }, undefined, undefined, ctx),
      /saw tab/,
    );

    writeFileSync(configPath, JSON.stringify({ panes: { mode: "tabs" } }));
    touch(configPath, 20);
    await assert.rejects(
      () => tool.execute("call-3", { name: "scout", task: "ping" }, undefined, undefined, ctx),
      /saw tab/,
    );
    assert.deepEqual(seen, ["split", "tab", "tab"]);

    const notices: string[] = [];
    fireSessionStart(hooks, notices);
    assert.match(notices.join("\n"), /panes\.mode/);
    fireShutdown(hooks);
  });

  it("writes a first config file whose only key is models", () => {
    const examplePath = join(agentDir, "copied-example.json");
    writeFileSync(
      examplePath,
      JSON.stringify({
        fromExample: true,
        outcomeLedger: false,
        status: { enabled: false },
        models: { agents: { scout: "example/model" }, tasks: {}, tasksThinking: {} },
      }),
    );

    const saved = writeTaskModelsConfig({
      agentDir,
      examplePath,
      tasks: { coding: ["provider/coder"] },
      tasksThinking: { coding: "high" },
    });
    const disk = JSON.parse(readFileSync(saved.path, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(disk), ["models"]);
    assert.equal(Object.hasOwn(disk, "outcomeLedger"), false);
    assert.equal(disk.fromExample, undefined);
    assert.equal(saved.config.outcomeLedger, true);
    assert.deepEqual(saved.config.models.tasks.coding, ["provider/coder"]);
  });

  it("names the broken field from /rex-doctor and prints the last five ledger lines", async () => {
    const configPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ panes: { mode: "tabs" } }));
    const ledger = ["ledger-line-1", "ledger-line-2", "ledger-line-3", "ledger-line-4", "ledger-line-5", "ledger-line-6"];
    writeFileSync(getOutcomeLedgerPath(agentDir), `${ledger.join("\n")}\n`);

    const { commands, hooks } = install(agentDir);
    assert.equal(commands.has("rex-doctor"), true);
    assert.equal(commands.has("rex-init"), true);
    const doctor = commands.get("rex-doctor");
    assert.ok(doctor);
    const notices: string[] = [];
    await doctor.handler("", {
      cwd: agentDir,
      hasUI: true,
      ui: {
        notify(text: string) {
          notices.push(text);
        },
      },
    });
    const text = notices.join("\n");
    assert.match(text, /REX_BLOCK is (set|unset)\./);
    assert.match(text, /panes\.mode/);
    assert.match(text, /Resume rule is pi --session with no flags, and dir is /);
    assert.match(text, /ledger-line-6/);
    assert.match(text, /ledger-line-2/);
    assert.equal(text.includes("ledger-line-1"), false);
    fireShutdown(hooks);
  });
});

function install(agentDir: string, surface?: object): {
  hooks: Hook[];
  commands: Map<string, CommandDef>;
  tools: Map<string, ToolDef>;
  notices: string[];
} {
  const hooks: Hook[] = [];
  const commands = new Map<string, CommandDef>();
  const tools = new Map<string, ToolDef>();
  const notices: string[] = [];
  const pi = {
    getThinkingLevel: () => "off",
    getActiveTools: () => [],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
    registerTool(def: { name: string } & ToolDef) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, def: CommandDef) {
      commands.set(name, def);
    },
    registerMessageRenderer() {},
    on(event: string, handler: (...args: unknown[]) => void) {
      hooks.push({ event, handler });
      return () => {};
    },
    events: {
      on() {
        return () => {};
      },
    },
  };
  const ext = createRexAgentsExtension({
    agentDir,
    ...(surface ? { surface: surface as never } : {}),
  });
  assert.doesNotThrow(() => ext(pi as unknown as ExtensionAPI));
  return { hooks, commands, tools, notices };
}

function fireSessionStart(hooks: Hook[], notices: string[]): void {
  const ctx = {
    mode: "tui",
    ui: {
      notify(text: string) {
        notices.push(text);
      },
      setWidget() {},
    },
  };
  for (const hook of hooks) {
    if (hook.event === "session_start") hook.handler({}, ctx);
  }
}

function fireShutdown(hooks: Hook[]): void {
  for (const hook of hooks) {
    if (hook.event === "session_shutdown") hook.handler({ reason: "test-end" });
  }
}

function touch(path: string, offsetSec: number): void {
  const when = new Date(Date.now() + offsetSec * 1000);
  utimesSync(path, when, when);
}
