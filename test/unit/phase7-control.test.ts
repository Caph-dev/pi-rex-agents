import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
      config: defaultRexAgentsConfig(),
      surface: {
        async readScreen(_sessionId: string, _blockId: string, lines = 40) {
          screenReads.push(lines);
          return "pi: command not found\n";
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
    await monitorOrdinaryRun(deps, failed, tempDir);

    const failedDelivery = runtime.heldDeliveries.at(-1);
    assert.equal(failedDelivery?.customType, REX_RESULT_MESSAGE_TYPE);
    const failedDetails = failedDelivery?.details as SubagentResultDetails;
    assert.equal(failedDetails.outcome, "failed");
    assert.equal(failedDetails.keepOpen, true);
    assert.equal(failedDetails.summary, "pi: command not found");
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
    await monitorOrdinaryRun(deps, succeeded, tempDir);
    const successDelivery = runtime.heldDeliveries.at(-1);
    const successDetails = successDelivery?.details as SubagentResultDetails;
    assert.equal(successDetails.outcome, "completed");
    assert.equal(successDetails.keepOpen, false);
    assert.deepEqual(closed, [succeeded.blockId]);

    const stayed = makeRun(tempDir, "stay-1", "planner");
    stayed.closeOnDone = false;
    writeExitSidecarAtomic(stayed.sessionFile, { type: "done", summary: "plan", keepOpen: true });
    runtime.runningSubagents.set(stayed.id, stayed);
    await monitorOrdinaryRun(deps, stayed, tempDir);
    const stayedDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(stayedDetails.keepOpen, true);
    assert.deepEqual(closed, [succeeded.blockId]);
    assert.deepEqual(screenReads, [120]);
  });

  it("uses failure summaries from the sidecar or session without terminal capture", async () => {
    const runtime = emptyRuntime();
    let captures = 0;
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: { async readScreen() { captures++; return "terminal output"; } } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
    };
    for (const source of ["sidecar", "session"]) {
      const run = makeRun(tempDir, source, "worker");
      const summary = `failure summary from ${source}`;
      if (source === "session") {
        writeFileSync(run.sessionFile, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: summary }] } })}\n`);
      }
      writeExitSidecarAtomic(run.sessionFile, {
        type: "error", errorMessage: "Child failed", summary: source === "sidecar" ? summary : undefined,
      });
      await monitorOrdinaryRun(deps, run, tempDir);
      const details = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
      assert.equal(details.outcome, "failed");
      assert.equal(details.summary, summary);
    }
    assert.equal(captures, 0);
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

  it("confirms worktree cancellation when the command block reports an exit", async () => {
    const runtime = emptyRuntime();
    const run = makeRun(tempDir, "worktree", "worker");
    run.worktree = {
      id: run.id,
      name: run.name,
      branch: "feat/test",
      baseSha: "base",
      path: tempDir,
      sourceCwd: tempDir,
      principalCheckout: tempDir,
      createdAt: new Date().toISOString(),
      status: "active",
    };
    runtime.runningSubagents.set(run.id, run);
    const calls: string[] = [];
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      childEntryPath: join(tempDir, "child.ts"),
      surface: {
        async sendEscape() { calls.push("escape"); },
        async sendText(_sessionId: string, _blockId: string, text: string) { calls.push(text); },
        async inspectBlock() {
          calls.push("inspect");
          const ended = calls.filter((call) => call === "inspect").length > 1;
          return {
            kind: "present" as const,
            observedAt: Date.now(),
            alive: !ended,
            ended,
            foregroundPid: 123,
            childPid: 123,
          };
        },
      } as unknown as RexSurfaceProvider,
    };

    const result = await stopSubagent(deps, { id: run.id, scope: "run" });
    assert.equal(result.status, "stopped");
    assert.deepEqual(calls, ["escape", "\u0003", "inspect", "inspect"]);
  });

  it("rex_agent_stop requires scope turn or run", async () => {
    const calls: string[] = [];
    const runtime = getOrCreateRuntimeState();
    runtime.runningSubagents.clear();
    const run = makeRun(tempDir, "stop-1", "worker");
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
          return { kind: "missing" };
        },
      } as unknown as RexSurfaceProvider,
    })(pi as unknown as ExtensionAPI);

    const stop = tools.get("rex_agent_stop");
    assert.ok(stop);
    try {
      assert.equal(tools.has("rex_agent_interrupt"), false);
      assert.equal(tools.has("rex_agent_cancel"), false);

      await assert.rejects(() => stop("1", { id: run.id }), /rex_agent_stop requires scope "turn" or "run"/);
      await assert.rejects(
        () => stop("2", { id: run.id, scope: "forever" }),
        /rex_agent_stop requires scope "turn" or "run"/,
      );
      assert.deepEqual(calls, []);

      const turnedText = textOf(await stop("3", { id: run.id, scope: "turn" }));
      assert.match(turnedText, /Interrupted the turn for "worker"/);
      assert.equal(turnedText.includes("deprecated"), false);
      assert.deepEqual(calls, ["escape"]);

      const stoppedText = textOf(await stop("4", { id: run.id, scope: "run" }));
      assert.match(stoppedText, /Stopped "worker"/);
      assert.equal(stoppedText.includes("deprecated"), false);
      assert.deepEqual(calls, ["escape", "close"]);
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

  it("copies a resume command with the session file and child extension", () => {
    const sessionFile = join(tempDir, "worktree child.jsonl");
    const childEntryPath = join(tempDir, "child extension.ts");
    assert.equal(
      childResumeCommand({ sessionFile }, childEntryPath),
      `pi --session '${sessionFile}' -e '${childEntryPath}'`,
    );
  });

  it("a non-git worktree error ends with a next step", async (t) => {
    const bare = join(tempDir, "not-a-repo");
    mkdirSync(bare);
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = realpathSync(tempDir);
    t.after(() => {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    });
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
  };
}

function makeRun(root: string, id: string, name: string): RunningSubagent {
  return {
    id,
    name,
    rexSessionId: `session-${id}`,
    blockId: `block-${id}`,
    cwd: root,
    sessionFile: join(root, `${id}.jsonl`),
    sentinelFile: join(root, `${id}.done`),
    mode: "task",
    interactive: false,
    closeOnDone: true,
    idleReminder: INITIAL_IDLE_REMINDER,
    plan: { model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "parent" },
    lifecycle: createLifecycle(1_000),
    abortController: new AbortController(),
  };
}
