import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createManagedWorktree } from "../../src/core/worktree.ts";
import { childResumeCommand } from "../../src/extension/commands.ts";
import { inspectParentPi } from "../../src/extension/doctor.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";
import type { RexSurfaceProvider } from "../../src/rex/surface.ts";
import { writeExitSidecarAtomic } from "../../src/core/completion.ts";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { createLifecycle } from "../../src/core/lifecycle.ts";
import { INITIAL_IDLE_REMINDER } from "../../src/core/mode.ts";
import {
  getOrCreateRuntimeState,
  monitorOrdinaryRun,
  REX_RESULT_MESSAGE_TYPE,
  stopSubagent,
  type RunningSubagent,
  type SubagentResultDetails,
  type SubagentRuntimeState,
} from "../../src/core/runner.ts";

describe("phase 7 child control", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-phase7-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("a failed completion leaves keepOpen true when closeOnDone is true", async () => {
    const screenReads: number[] = [];
    const closed: string[] = [];
    const runtime = emptyRuntime();
    const deps = {
      runtime,
      config: { ...defaultRexAgentsConfig(), outcomeLedger: false },
      surface: {
        async readScreen(_sessionId: string, _blockId: string, lines = 40) {
          screenReads.push(lines);
          return "pi: command not found\n__REX_AGENT_DONE_127__\n";
        },
        async closeBlock(_sessionId: string, blockId: string) {
          closed.push(blockId);
        },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
      agentDir: tempDir,
    };

    const failed = makeRun(tempDir, "fail-1", "scout-auth");
    failed.closeOnDone = true;
    writeExitSidecarAtomic(failed.sessionFile, {
      type: "error",
      errorMessage: "Subagent process exited with code 127.",
      keepOpen: false,
    });
    runtime.runningSubagents.set(failed.id, failed);
    await monitorOrdinaryRun(
      deps,
      failed,
      null,
      "pi",
      async (ctx) => {
        const screen = await ctx.readScreen(120);
        return { summary: screen.replace(/__REX_AGENT_DONE_\d+__/g, "").trim() };
      },
      tempDir,
    );

    const failedDelivery = runtime.heldDeliveries.at(-1);
    assert.equal(failedDelivery?.customType, REX_RESULT_MESSAGE_TYPE);
    const failedDetails = failedDelivery?.details as SubagentResultDetails;
    assert.equal(failedDetails.outcome, "failed");
    assert.equal(failedDetails.keepOpen, true);
    assert.equal(failedDetails.summary.includes("command not found"), true);
    assert.equal(failedDetails.summary.includes("__REX_AGENT_DONE_127__"), false);
    assert.deepEqual(screenReads, [120]);
    assert.deepEqual(closed, []);

    const succeeded = makeRun(tempDir, "ok-1", "scout-auth");
    succeeded.closeOnDone = true;
    writeExitSidecarAtomic(succeeded.sessionFile, {
      type: "done",
      summary: "PONG",
      keepOpen: false,
    });
    runtime.runningSubagents.set(succeeded.id, succeeded);
    await monitorOrdinaryRun(deps, succeeded, null, "pi", async () => ({ summary: "PONG" }), tempDir);
    const successDelivery = runtime.heldDeliveries.at(-1);
    const successDetails = successDelivery?.details as SubagentResultDetails;
    assert.equal(successDetails.outcome, "completed");
    assert.equal(successDetails.keepOpen, false);
    assert.deepEqual(closed, [succeeded.blockId]);

    const stayed = makeRun(tempDir, "stay-1", "planner");
    stayed.closeOnDone = false;
    writeExitSidecarAtomic(stayed.sessionFile, { type: "done", summary: "plan", keepOpen: true });
    runtime.runningSubagents.set(stayed.id, stayed);
    await monitorOrdinaryRun(deps, stayed, null, "pi", async () => ({ summary: "plan" }), tempDir);
    const stayedDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(stayedDetails.keepOpen, true);
    assert.deepEqual(closed, [succeeded.blockId]);
  });

  it("rex_agent_stop with scope turn interrupts and scope run stops", async () => {
    const calls: string[] = [];
    const runtime = emptyRuntime();
    const turnRun = makeRun(tempDir, "turn-1", "worker");
    const stopRun = makeRun(tempDir, "run-1", "reviewer");
    runtime.runningSubagents.set(turnRun.id, turnRun);
    runtime.runningSubagents.set(stopRun.id, stopRun);
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async sendEscape() {
          calls.push("escape");
        },
        async sendText() {
          calls.push("text");
        },
        async closeBlock() {
          calls.push("close");
        },
        async inspectBlock() {
          return { kind: "missing" as const };
        },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
    };

    const turned = await stopSubagent(deps, { id: turnRun.id, scope: "turn" });
    assert.equal(turned.scope, "turn");
    assert.equal(turned.status, "interrupted");
    assert.equal(turned.name, "worker");
    assert.deepEqual(calls, ["escape"]);
    assert.equal(typeof turnRun.lifecycle.interruptRequestedAt, "number");

    const stopped = await stopSubagent(deps, { id: stopRun.id, scope: "run" });
    assert.equal(stopped.scope, "run");
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.name, "reviewer");
    assert.deepEqual(calls, ["escape", "close"]);
  });

  it("deprecated control names call rex_agent_stop and include one deprecation line", async () => {
    const runtime = getOrCreateRuntimeState();
    runtime.runningSubagents.clear();
    const run = makeRun(tempDir, "dep-1", "worker");
    runtime.runningSubagents.set(run.id, run);
    const tools = new Map<string, ToolExecute>();
    const pi = {
      registerTool(def: { name: string; execute: ToolExecute }) {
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
    createRexAgentsExtension({
      agentDir: tempDir,
      config: defaultRexAgentsConfig(),
      surface: {
        async sendEscape() {},
        async sendText() {},
        async closeBlock() {},
        async inspectBlock() {
          return { kind: "missing" };
        },
      } as unknown as RexSurfaceProvider,
    })(pi as unknown as ExtensionAPI);

    try {
      const interrupt = await tools.get("rex_agent_interrupt")?.("1", { id: run.id });
      const interruptText = textOf(interrupt);
      assert.match(interruptText, /Sent Escape interrupt to "worker"/);
      assert.equal(
        interruptText.trim().split("\n").at(-1),
        'rex_agent_interrupt is deprecated. Use rex_agent_stop({ scope: "turn" }).',
      );

      const cancel = await tools.get("rex_agent_cancel")?.("2", { id: run.id });
      assert.equal(
        textOf(cancel).trim().split("\n").at(-1),
        'rex_agent_cancel is deprecated. Use rex_agent_stop({ scope: "run" }).',
      );

      const again = makeRun(tempDir, "dep-2", "reviewer");
      runtime.runningSubagents.set(again.id, again);
      const bare = await tools.get("rex_agent_stop")?.("3", { id: again.id });
      const bareText = textOf(bare);
      assert.match(bareText, /Stopped "reviewer"/);
      assert.equal(
        bareText.trim().split("\n").at(-1),
        'rex_agent_stop without scope is deprecated. Pass scope "turn" or "run".',
      );

      const scopedRun = makeRun(tempDir, "dep-3", "planner");
      runtime.runningSubagents.set(scopedRun.id, scopedRun);
      const scoped = await tools.get("rex_agent_stop")?.("4", { id: scopedRun.id, scope: "turn" });
      const scopedText = textOf(scoped);
      assert.match(scopedText, /Interrupted the turn for "planner"/);
      assert.equal(scopedText.includes("deprecated"), false);
    } finally {
      runtime.runningSubagents.clear();
    }
  });

  it("/rex-agents text includes a running child's name", async () => {
    const runtime = getOrCreateRuntimeState();
    runtime.runningSubagents.clear();
    const run = makeRun(tempDir, "kid", "scout-auth");
    runtime.runningSubagents.set(run.id, run);
    const commands = new Map<string, (args: string, ctx: CommandCtx) => Promise<void>>();
    const pi = {
      registerTool() {},
      registerCommand(name: string, def: { handler: (args: string, ctx: CommandCtx) => Promise<void> }) {
        commands.set(name, def.handler);
      },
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
    createRexAgentsExtension({
      agentDir: tempDir,
      config: defaultRexAgentsConfig(),
      surface: { async focusBlock() {} } as unknown as RexSurfaceProvider,
    })(pi as unknown as ExtensionAPI);

    const seen: string[] = [];
    try {
      await commands.get("rex-agents")?.("", {
        hasUI: true,
        cwd: tempDir,
        ui: {
          notify(message: string) {
            seen.push(message);
          },
          async select(title: string) {
            seen.push(title);
            return undefined;
          },
        },
      });
      assert.match(seen.join("\n"), /scout-auth/);
    } finally {
      runtime.runningSubagents.clear();
    }
  });

  it("copies a worktree resume command as pi --session and the session uuid", () => {
    const sessionFile = join(tempDir, "wt.jsonl");
    const id = "12345678-1234-1234-1234-123456789abc";
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id })}\n`);
    const command = childResumeCommand(
      { sessionFile, worktree: { branch: "feat/readme" } },
      join(tempDir, "child.ts"),
    );
    assert.equal(command, `pi --session ${id}`);
    const unread = childResumeCommand(
      { sessionFile: join(tempDir, "missing.jsonl"), worktree: { branch: "feat/readme" } },
      join(tempDir, "child.ts"),
    );
    assert.equal(unread.includes("-e"), false);
    assert.match(unread, /^pi --session /);
  });

  it("a non-git worktree error ends with a next step", async () => {
    const bare = join(tempDir, "not-a-repo");
    mkdirSync(bare);
    await assert.rejects(
      () =>
        createManagedWorktree({
          id: "nogit",
          name: "nogit",
          sourceCwd: bare,
          branch: "feat/x",
          agentDir: tempDir,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Command failed: git rev-parse --show-toplevel/);
        assert.match(error.message, /not a git repository/);
        assert.equal(error.message.trim().split("\n").at(-1), "cd /path/to/repository && /rex-worktree feat/x");
        return true;
      },
    );
  });

  it("a missing pi error ends with a next step", () => {
    const missing = inspectParentPi({ PATH: "" });
    assert.equal(missing.ok, false);
    assert.match(missing.text, /^pi was not found on PATH\./);
    assert.equal(missing.text.trim().split("\n").at(-1), 'export PI_BIN="$(command -v pi)"');

    const badBin = inspectParentPi({ PI_BIN: "/no/such/pi", PATH: "" });
    assert.equal(badBin.ok, false);
    assert.match(badBin.text, /^PI_BIN \/no\/such\/pi was not found\./);
    assert.equal(badBin.text.trim().split("\n").at(-1), "unset PI_BIN");
  });
});

type CommandCtx = {
  hasUI: boolean;
  cwd: string;
  ui: {
    notify: (message: string, type?: string) => void;
    select: (title: string, options: string[]) => Promise<string | undefined>;
  };
};

type ToolResult = { content?: Array<{ type?: string; text?: string }> };
type ToolExecute = (id: string, params: { id?: string; scope?: string }) => Promise<ToolResult>;

function textOf(result: ToolResult | undefined): string {
  return result?.content?.find((part) => part.type === "text")?.text ?? "";
}

function emptyRuntime(): SubagentRuntimeState {
  return {
    runningSubagents: new Map(),
    heldDeliveries: [],
    eventWatchers: new Map(),
  };
}

function makeRun(root: string, id: string, name: string): RunningSubagent {
  return {
    id,
    name,
    task: "ping",
    cli: "pi",
    supportsTurnInterrupt: true,
    rexSessionId: `session-${id}`,
    windowId: `window-${id}`,
    blockId: `block-${id}`,
    worktreeSession: false,
    cwd: root,
    sessionFile: join(root, `${id}.jsonl`),
    artifactDir: root,
    sentinelFile: join(root, `${id}.done`),
    mode: "task",
    interactive: false,
    autoExit: true,
    closeOnDone: true,
    persistent: false,
    idleReminder: INITIAL_IDLE_REMINDER,
    notify: false,
    plans: [{ model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "parent" }],
    planIndex: 0,
    attemptedModels: ["p/m"],
    lifecycle: createLifecycle(1_000),
    abortController: new AbortController(),
    launchOptionsSnapshot: { name, task: "ping" },
  };
}
