import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";
import { modeBehavior, resolveAgentMode } from "../../src/core/mode.ts";
import { createRuntimeState } from "../../src/core/runtime.ts";
import type { RexSurfaceProvider } from "../../src/rex/surface.ts";

describe("agent mode", () => {
  let tempDir: string | undefined;

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("uses task when mode is omitted and rejects an unknown mode", () => {
    assert.equal(resolveAgentMode(), "task");
    assert.equal(resolveAgentMode({}), "task");
    assert.equal(resolveAgentMode({ mode: "task" }), "task");
    assert.equal(resolveAgentMode({ mode: "interactive" }), "interactive");
    assert.deepEqual(modeBehavior("task"), { autoExit: true, interactive: false });
    assert.deepEqual(modeBehavior("interactive"), { autoExit: false, interactive: true });
    assert.throws(() => resolveAgentMode({ mode: "forever" }), /Invalid mode "forever". Expected task or interactive/);
  });

  it("launches planner as interactive and a launch without mode as task", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-mode-"));
    const preambles: string[] = [];
    const tools = new Map<string, LaunchExecute>();
    const pi = {
      getThinkingLevel: () => "off",
      registerTool(def: { name: string; execute: LaunchExecute }) {
        tools.set(def.name, def.execute);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      on() {
        return () => {};
      },
      events: {
        on() {
          return () => {};
        },
      },
    };
    const config = defaultRexAgentsConfig();
    createRexAgentsExtension({
      agentDir: tempDir,
      config,
      runtime: createRuntimeState(),
      surface: {
        async launchSurface(options: { scriptPreamble: string }) {
          preambles.push(options.scriptPreamble);
          throw new Error("stop before monitor");
        },
      } as unknown as RexSurfaceProvider,
    })(pi as unknown as ExtensionAPI);

    const ctx = {
      cwd: tempDir,
      model: { provider: "test", id: "parent" },
      hasUI: false,
      ui: { notify() {}, setWidget() {} },
      sessionManager: {
        getSessionFile: () => join(tempDir!, "parent.jsonl"),
        getSessionId: () => "parent-session",
      },
    };
    const launch = tools.get("rex_agent");
    assert.ok(launch);

    await assert.rejects(
      () => launch("1", { name: "plan", task: "design", agent: "planner" }, undefined, undefined, ctx),
      /stop before monitor/,
    );
    assert.match(preambles[0] ?? "", /export PI_REX_AGENT_MODE=interactive/);
    assert.equal((preambles[0] ?? "").includes("PI_REX_AGENT_AUTO_EXIT"), false);

    await assert.rejects(
      () => launch("2", { name: "plan", task: "design", agent: "planner", mode: "task" }, undefined, undefined, ctx),
      /stop before monitor/,
    );
    assert.match(preambles[1] ?? "", /export PI_REX_AGENT_MODE=task/);
    assert.equal((preambles[1] ?? "").includes("PI_REX_AGENT_AUTO_EXIT"), false);

    await assert.rejects(
      () => launch("3", { name: "scout", task: "look", agent: "scout" }, undefined, undefined, ctx),
      /stop before monitor/,
    );
    assert.match(preambles[2] ?? "", /export PI_REX_AGENT_MODE=task/);

    await assert.rejects(
      () => launch("4", { name: "bad", task: "do", mode: "forever" }, undefined, undefined, ctx),
      /Invalid mode "forever"/,
    );
    assert.equal(preambles.length, 3);
  });
});

type LaunchExecute = (
  id: string,
  params: {
    name: string;
    task: string;
    agent?: string;
    mode?: string;
  },
  signal: undefined,
  onUpdate: undefined,
  ctx: {
    cwd: string;
    model: { provider: string; id: string };
    hasUI: boolean;
    ui: { notify: () => void; setWidget: () => void };
    sessionManager: { getSessionFile: () => string; getSessionId: () => string };
  },
) => Promise<unknown>;
