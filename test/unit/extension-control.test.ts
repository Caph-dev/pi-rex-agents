import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createManagedWorktree, readWorktreeRegistry, upsertWorktreeRecord } from "../../src/core/worktree.ts";
import { childResumeCommand } from "../../src/extension/commands.ts";
import { inspectParentPi } from "../../src/extension/doctor.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";
import type { RexSurfaceProvider, SurfaceLaunchOptions } from "../../src/rex/surface.ts";
import { writeLaunchPolicy } from "../../src/core/session.ts";
import { stopSubagent } from "../../src/core/control.ts";
import { monitorRun } from "../../src/core/monitor.ts";
import { writeExitSidecarAtomic } from "../../src/core/completion.ts";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { createLifecycle } from "../../src/core/lifecycle.ts";
import {
  cleanupRuntimeOnShutdown, createRuntimeState, flushHeldDeliveries, getSharedRuntimeState, REX_RESULT_MESSAGE_TYPE,
  type RunningSubagent, type SubagentResultDetails,
} from "../../src/core/runtime.ts";

describe("Rex extension control", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-extension-control-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("a failed completion leaves keepOpen true when closeOnDone is true", async () => {
    const screenReads: number[] = [];
    const closed: string[] = [];
    const runtime = createRuntimeState();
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
    await monitorRun(deps, failed, tempDir);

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
    await monitorRun(deps, succeeded, tempDir);
    const successDelivery = runtime.heldDeliveries.at(-1);
    const successDetails = successDelivery?.details as SubagentResultDetails;
    assert.equal(successDetails.outcome, "completed");
    assert.equal(successDetails.keepOpen, false);
    assert.deepEqual(closed, [succeeded.blockId]);

    const stayed = makeRun(tempDir, "stay-1", "planner");
    stayed.closeOnDone = false;
    writeExitSidecarAtomic(stayed.sessionFile, { type: "done", summary: "plan", keepOpen: true });
    runtime.runningSubagents.set(stayed.id, stayed);
    await monitorRun(deps, stayed, tempDir);
    const stayedDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(stayedDetails.keepOpen, true);
    assert.deepEqual(closed, [succeeded.blockId]);
    assert.deepEqual(screenReads, [120]);
  });

  it("uses failure summaries from the sidecar or session without terminal capture", async () => {
    const runtime = createRuntimeState();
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
      await monitorRun(deps, run, tempDir);
      const details = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
      assert.equal(details.outcome, "failed");
      assert.equal(details.summary, summary);
    }
    assert.equal(captures, 0);
  });

  it("rex_agent_stop with scope turn interrupts and scope run stops", async () => {
    const calls: string[] = [];
    const runtime = createRuntimeState();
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
    const runtime = createRuntimeState();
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

  it("registers the four parent tools, five commands and single result renderer", () => {
    const { tools, commands, renderers } = install(tempDir);
    assert.deepEqual([...tools.keys()], ["rex_agent", "rex_agent_list", "rex_agent_stop", "rex_worktree_remove"]);
    assert.deepEqual([...commands.keys()].sort(), ["rex-agent", "rex-agents", "rex-doctor", "rex-init", "rex-worktree"]);
    assert.deepEqual(renderers, [REX_RESULT_MESSAGE_TYPE]);
    for (const tool of tools.values()) assert.equal(tool.namespace?.name, "rex_agents");
    assert.deepEqual(Object.keys(tools.get("rex_agent")!.parameters.properties ?? {}).sort(), [
      "accept", "agent", "cwd", "fork", "mode", "model", "name", "resumeSession", "task", "thinking", "worktree",
    ]);
  });

  it("resumes through rex_agent with the original policy and refuses unsafe resume inputs", async () => {
    const sessionFile = join(tempDir, "previous.jsonl");
    const launches: SurfaceLaunchOptions[] = [];
    const { runtime, execute, ctx } = install(tempDir, {
      async launchSurface(options) {
        launches.push(options);
        writeExitSidecarAtomic(sessionFile, { type: "done", summary: "resumed" });
        return { sessionId: "s", blockId: "b", windowId: "w", worktreeSession: false };
      },
      async closeBlock() {},
    });
    const params = { resumeSession: " previous.jsonl ", task: "Follow up", mode: "interactive" };
    await assert.rejects(() => execute("rex_agent", params, ctx), /Session file does not exist/);
    writeFileSync(sessionFile, "{\"type\":\"session\"}\n");
    await assert.rejects(() => execute("rex_agent", params, ctx), /Missing launch policy sidecar/);
    writeFileSync(`${sessionFile}.policy.json`, "{");
    await assert.rejects(() => execute("rex_agent", params, ctx), /Malformed launch policy sidecar/);
    const policy = { tools: "read,rex_agent_done,rex_agent_ping", denyTools: ["bash", "rex_agent"], spawningDenied: true, worktree: true, agent: "scout" };
    writeLaunchPolicy(sessionFile, policy);
    await assert.rejects(() => execute("rex_agent", params, ctx), /Cannot resume managed worktree session.*retained Rex/);
    assert.equal(launches.length, 0);
    writeLaunchPolicy(sessionFile, { ...policy, worktree: false });
    const res = await execute("rex_agent", params, ctx);
    assert.match(textOf(res), /Resumed Rex subagent/);
    assert.match(launches[0].command, /--tools read,rex_agent_done,rex_agent_ping/);
    assert.match(launches[0].scriptPreamble, /export PI_DENY_TOOLS=bash,rex_agent/);
    assert.match(launches[0].scriptPreamble, /export PI_REX_AGENT_MODE=interactive/);
    assert.match(launches[0].scriptPreamble, /export PI_REX_AGENT_AGENT=scout/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runtime.runningSubagents.size, 0);
    assert.equal((runtime.heldDeliveries[0]?.details as SubagentResultDetails).summary, "resumed");
  });

  it("lists roles, runs, and worktrees and shares the custom worktree registry across tools and commands", async () => {
    const repoDir = join(tempDir, "repo");
    const agentDir = join(tempDir, "custom-agent");
    mkdirSync(repoDir);
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    writeFileSync(join(agentDir, "agents", "custom.md"), "---\nname: registry-role\n---\nRole body\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    const tree = execFileSync("git", ["mktree"], { cwd: repoDir, input: "", encoding: "utf8" }).trim();
    const commit = execFileSync("git", ["-c", "user.name=Rex Test", "-c", "user.email=test@example.com", "commit-tree", tree, "-m", "fixture"], { cwd: repoDir, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "HEAD", commit], { cwd: repoDir });
    const record = await createManagedWorktree({ id: "wt", name: "wt", sourceCwd: repoDir, branch: "test/custom-agent-dir", agentDir });
    upsertWorktreeRecord({ ...record, rexSessionId: "test-session" }, agentDir);
    const killed: string[] = [];
    const { commands, runtime, execute, notices, ctx } = install(agentDir, {
      async isAvailable() { return true; },
      async killSession(id) { killed.push(id); },
    }, repoDir);
    const run = makeRun(tempDir, "active", "worker");
    run.worktree = record;
    runtime.runningSubagents.set(run.id, run);
    const result = await execute("rex_agent_list", {}, ctx);
    const details = result.details as { roles: { name: string }[]; activeRuns: { id: string }[]; worktrees: { record: { id: string } }[] };
    assert.ok(details.roles.some((role) => role.name === "registry-role"));
    assert.equal(details.activeRuns[0].id, run.id);
    assert.equal(details.worktrees[0].record.id, record.id);
    assert.match(textOf(result), /Managed Rex worktrees/);
    const worktree = commands.get("rex-worktree")!;
    await worktree("list", ctx);
    assert.match(notices.at(-1) ?? "", /test\/custom-agent-dir/);
    const blocked = await execute("rex_worktree_remove", { target: record.branch }, ctx);
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /active subagent/);
    runtime.runningSubagents.clear();
    await worktree(`remove ${record.branch}`, ctx);
    assert.match(notices.at(-1) ?? "", /Removed worktree test\/custom-agent-dir/);
    assert.equal(readWorktreeRegistry(agentDir)[0].status, "removed");
    assert.equal(existsSync(record.path), false);
    assert.deepEqual(killed, ["test-session"]);
  });

  it("rex_agent_stop requires scope turn or run", async () => {
    const calls: string[] = [];
    const { runtime, execute } = install(tempDir, {
      async sendEscape() { calls.push("escape"); },
      async closeBlock() { calls.push("close"); },
      async inspectBlock() { return { kind: "missing" }; },
    });
    const run = makeRun(tempDir, "stop-1", "worker");
    runtime.runningSubagents.set(run.id, run);
    for (const scope of [undefined, "forever"]) {
      await assert.rejects(() => execute("rex_agent_stop", { id: run.id, scope }), /requires scope "turn" or "run"/);
    }
    assert.deepEqual(calls, []);
    assert.match(textOf(await execute("rex_agent_stop", { id: run.id, scope: "turn" })), /Interrupted the turn for "worker"/);
    assert.match(textOf(await execute("rex_agent_stop", { id: run.id, scope: "run" })), /Stopped "worker"/);
    assert.deepEqual(calls, ["escape", "close"]);
  });

  it("/rex-agents lists running children and offers a copyable resume command", async () => {
    const { commands, runtime, ctx, notices, childEntryPath } = install(tempDir);
    const run = makeRun(tempDir, "kid", "scout-auth");
    runtime.runningSubagents.set(run.id, run);
    const agentList = commands.get("rex-agents")!;
    await agentList("", ctx);
    assert.match(notices.at(-1) ?? "", /scout-auth/);
    const choices: string[] = [];
    const interactive = { ...ctx, hasUI: true, ui: { ...ctx.ui, async select(title: string, options: string[]) {
      choices.push(title, ...options);
      return choices.length === 2 ? options[0] : undefined;
    } } } as ExtensionCommandContext;
    await agentList("", interactive);
    assert.ok(choices.includes("Copy resume command"));
    run.sessionFile = join(tempDir, "child session.jsonl");
    assert.equal(childResumeCommand(run, childEntryPath), `pi --session '${run.sessionFile}' -e '${childEntryPath}'`);
  });

  it("preserves runs, placement and queued results on reload and isolates injected runtimes", () => {
    const { runtime } = install(tempDir);
    assert.notEqual(runtime, createRuntimeState());
    assert.equal(getSharedRuntimeState(), getSharedRuntimeState());
    const run = makeRun(tempDir, "worker", "worker");
    runtime.runningSubagents.set(run.id, run);
    runtime.agentsWindows.set("window", { sessionId: "s", blocks: [run.blockId] });
    runtime.widgetInterval = setInterval(() => {}, 1_000);
    runtime.heldDeliveries.push({ customType: REX_RESULT_MESSAGE_TYPE, content: "finished", details: {} });
    cleanupRuntimeOnShutdown("reload", runtime);
    assert.equal(runtime.sessionSwitching, true);
    assert.equal(runtime.widgetInterval, null);
    assert.equal(runtime.runningSubagents.get(run.id), run);
    assert.equal(runtime.agentsWindows.size, 1);
    const delivered: string[] = [];
    runtime.liveApi = { sendMessage: (message: { content: string }) => delivered.push(message.content) } as unknown as ExtensionAPI;
    flushHeldDeliveries(runtime);
    assert.deepEqual(delivered, ["finished"]);
    cleanupRuntimeOnShutdown("quit", runtime);
    assert.equal(runtime.runningSubagents.size, 0);
    assert.equal(run.abortController.signal.aborted, true);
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

type ToolResult = { content: Array<{ type: string; text?: string }>; details: unknown; isError?: boolean };

function textOf(result: ToolResult): string {
  return result.content.find((part) => part.type === "text")?.text ?? "";
}

function install(agentDir: string, surface: Partial<RexSurfaceProvider> = {}, cwd = agentDir) {
  type Tool = { name: string; namespace?: { name: string }; parameters: { properties?: object };
    execute(id: string, params: object, signal: undefined, update: undefined, ctx: ExtensionContext): Promise<ToolResult> };
  type Command = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const runtime = createRuntimeState();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const renderers: string[] = [];
  const notices: string[] = [];
  const pi = {
    getThinkingLevel: () => "off",
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: (name: string, { handler }: { handler: Command }) => commands.set(name, handler),
    registerMessageRenderer: (name: string) => renderers.push(name),
    on() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd, hasUI: false, model: { provider: "test", id: "parent" },
    sessionManager: { getSessionFile: () => join(cwd, "parent.jsonl"), getSessionId: () => "parent" },
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext;
  const childEntryPath = join(agentDir, "child extension.ts");
  createRexAgentsExtension({ agentDir, runtime, childEntryPath, surface: surface as RexSurfaceProvider, config: defaultRexAgentsConfig() })(pi);
  const execute = (name: string, params: object, context = ctx) => tools.get(name)!.execute("call", params, undefined, undefined, context);
  return { runtime, tools, commands, renderers, notices, execute, ctx, childEntryPath };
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
    closeOnDone: true,
    plan: { model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "parent" },
    lifecycle: createLifecycle(1_000),
    abortController: new AbortController(),
  };
}
