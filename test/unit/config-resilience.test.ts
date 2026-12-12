import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultRexAgentsConfig, getRexAgentsConfigPath, loadRexAgentsConfig } from "../../src/core/config.ts";
import { createRuntimeState } from "../../src/core/runtime.ts";
import { inspectParentPi } from "../../src/extension/doctor.ts";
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
    assert.deepEqual(loaded.config, defaultRexAgentsConfig());
    assert.equal(loaded.error?.includes(configPath), true);
    assert.match(loaded.error ?? "", /Malformed JSON/);

    const { hooks, commands, notices } = install(agentDir);
    assert.equal(commands.has("rex-doctor"), true);
    assert.equal(commands.has("rex-init"), true);
    fireSessionStart(hooks, notices);
    assert.equal(notices.some((text) => text.includes(configPath) && text.includes("Malformed JSON")), true);
    fireShutdown(hooks);
  });

  it("warns about unknown keys while applying valid fields", () => {
    const configPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      panes: { mdoe: "tab", direction: "down" },
      models: { scout: { model: " test/scout ", futureFlag: true } },
    }));

    const loaded = loadRexAgentsConfig({ agentDir });
    assert.equal(loaded.error, null);
    assert.deepEqual(loaded.config.panes, { mode: "grouped", direction: "down", maxPerTab: 4 });
    assert.deepEqual(loaded.config.models, { scout: { model: "test/scout" } });
    assert.deepEqual(loaded.config.warnings, [
      `Unknown config key "panes.mdoe" in ${configPath}`,
      `Unknown config key "models.scout.futureFlag" in ${configPath}`,
    ]);

    const { hooks, notices } = install(agentDir);
    fireSessionStart(hooks, notices);
    assert.match(notices.join("\n"), /Unknown config key "panes.mdoe"/);
    fireShutdown(hooks);
  });

  it("rereads a changed config file before launch and keeps the last good config", async () => {
    const configPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ panes: { mode: "split" } }));

    const seen: string[] = [];
    const surface = {
      allowOutsideRex: true,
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

  it("defaults and identifies the failing field for invalid sections and values", () => {
    const path = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    const invalid = [
      [null, "root"],
      [{ rex: null }, "rex"],
      [{ status: { enabled: "false" } }, "status.enabled"],
      [{ panes: { maxPerTab: 0 } }, "panes.maxPerTab"],
      [{ spawning: { maxDepth: 1.5 } }, "spawning.maxDepth"],
      [{ models: { worker: [] } }, "models.worker"],
      [{ models: { worker: { model: 4 } } }, "models.worker.model"],
      [{ models: { worker: { thinking: "extreme" } } }, "models.worker.thinking"],
    ] as const;
    for (const [raw, field] of invalid) {
      writeFileSync(path, JSON.stringify(raw));
      const loaded = loadRexAgentsConfig({ agentDir });
      assert.deepEqual(loaded.config, defaultRexAgentsConfig());
      assert.ok(loaded.error?.includes(`${path}: ${field} must be`), loaded.error ?? undefined);
    }
  });

  it("checks real Rex error, invalid roles, effective reasoning-clamped models, unresolved roles, and directory PI_BIN", async () => {
    // Directory is NOT an executable Pi file
    const dirCheck = inspectParentPi({ PI_BIN: agentDir, PATH: "" });
    assert.equal(dirCheck.ok, false);
    assert.match(dirCheck.text, /not an executable file/);

    const configPath = getRexAgentsConfigPath(agentDir);
    mkdirSync(join(agentDir, "rex-agents"), { recursive: true });
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    writeFileSync(join(agentDir, "agents", "pinned.md"), "---\nname: pinned\nmodel: test/frontmatter-missing\n---\nBody\n");
    writeFileSync(join(agentDir, "agents", "broken.md"), "---\nname: broken\nmode: specialist\n---\nBody\n");
    writeFileSync(configPath, JSON.stringify({ panes: { mode: "tabs" } }));
    let connected = false;
    let checks = 0;
    const { commands } = install(agentDir, {
      async checkAvailability() {
        checks++;
        return connected
          ? { ok: true as const, context: { sessionId: "s1" } }
          : { ok: false as const, error: "rex daemon connection refused" };
      },
    });
    const doctor = commands.get("rex-doctor");
    assert.ok(doctor);
    const notices: { text: string; level: string }[] = [];
    const ctx = {
      cwd: agentDir,
      model: { provider: "test", id: "known" },
      modelRegistry: {
        getAvailable: () => [
          { provider: "test", id: "known", reasoning: true },
          { provider: "test", id: "plain", reasoning: false },
        ],
      },
      ui: { notify(text: string, level: string) { notices.push({ text, level }); } },
    };
    await doctor.handler("", ctx);
    assert.match(notices[0].text, /rex daemon connection refused/);
    assert.match(notices[0].text, /panes\.mode/);
    assert.match(notices[0].text, /Role file issues/);
    assert.match(notices[0].text, /Invalid mode "specialist"/);
    assert.equal(notices[0].level, "warning");
    assert.equal(checks, 1);

    connected = true;
    writeFileSync(configPath, JSON.stringify({
      models: {
        scout: { model: "test/plain", thinking: "high" },
        worker: { model: "test/missing" },
        pinned: "test/known",
        unusedRole: "test/ghost",
      },
    }));
    touch(configPath, 10);
    await doctor.handler("", ctx);
    assert.match(notices[1].text, /Rex connected/);
    assert.match(notices[1].text, /worker effective model test\/missing \(config\) is not in the authenticated catalog/);
    assert.match(notices[1].text, /pinned effective model test\/frontmatter-missing \(frontmatter\) is not in the authenticated catalog/);
    assert.match(notices[1].text, /Unused or hidden config models[\s\S]*unusedRole: test\/ghost/);
    assert.equal(notices[1].level, "warning");

    // Clean catalog + non-reasoning clamping shown accurately; missing parent model fails unresolved role
    rmSync(join(agentDir, "agents", "pinned.md"));
    rmSync(join(agentDir, "agents", "broken.md"));
    writeFileSync(configPath, JSON.stringify({ models: { scout: { model: "test/plain", thinking: "high" } } }));
    touch(configPath, 20);
    await doctor.handler("", ctx);
    assert.match(notices[2].text, /- scout: test\/plain \[off\] \(config\)/);

    await doctor.handler("", { ...ctx, model: undefined });
    assert.match(notices[3].text, /worker: no configured model and no active parent model/);
    assert.equal(notices[3].level, "warning");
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
    runtime: createRuntimeState(),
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
