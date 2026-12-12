import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { consumeExitSidecar, consumePingSidecar } from "../../src/core/completion.ts";
import { createLifecycle } from "../../src/core/lifecycle.ts";
import { getSharedRuntimeState } from "../../src/core/runtime.ts";
import childExtension, { buildCompletionSidecar } from "../../src/extension/child.ts";

const ENV_KEYS = [
  "PI_REX_AGENT_ID",
  "PI_REX_AGENT_SESSION",
  "PI_REX_AGENT_EXIT_FILE",
  "PI_REX_AGENT_ACCEPT_CMD",
  "PI_REX_AGENT_ACCEPT_TIMEOUT_MS",
  "PI_REX_AGENT_MODE",
  "PI_REX_AGENT_CLOSE_ON_DONE",
  "PI_REX_AGENT_WORKTREE",
  "PI_REX_AGENT_SESSION_OFFSET",
  "PI_REX_AGENT_PRELUDE_TURNS",
] as const;

describe("/rex-done & child completion guards", () => {
  const saved = new Map<string, string | undefined>();

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    getSharedRuntimeState().runningSubagents.clear();
  });

  function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>): void {
    for (const key of ENV_KEYS) {
      if (!saved.has(key)) saved.set(key, process.env[key]);
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  function installChild() {
    const tools = new Map<string, { executionMode?: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const hooks = new Map<string, Array<(...args: unknown[]) => Promise<void> | void>>();
    const sentMessages: string[] = [];
    childExtension({
      registerShortcut() {},
      on(event: string, handler: (...args: unknown[]) => Promise<void> | void) {
        const list = hooks.get(event) ?? [];
        list.push(handler);
        hooks.set(event, list);
      },
      getActiveTools() { return []; },
      setActiveTools() {},
      sendUserMessage(text: string) { sentMessages.push(text); },
      registerTool(def: { name: string; executionMode?: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }) {
        tools.set(def.name, def);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, def);
      },
    } as never);
    return { tools, commands, hooks, sentMessages };
  }

  it("writes run-scoped sidecar, uses sequential tool execution, and preserves completion guard across /reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-"));
    try {
      const toolSession = join(dir, "tool.jsonl");
      const toolExit = join(dir, "exit-tool.json");
      const commandExit = join(dir, "exit-cmd.json");
      const pingExit = join(dir, "exit-ping.json");

      setEnv({
        PI_REX_AGENT_ID: "child-1",
        PI_REX_AGENT_SESSION: toolSession,
        PI_REX_AGENT_EXIT_FILE: toolExit,
        PI_REX_AGENT_MODE: "interactive",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });

      const first = installChild();
      assert.deepEqual([...first.tools.keys()], ["rex_agent_done", "rex_agent_ping"]);
      assert.equal(first.tools.get("rex_agent_done")?.executionMode, "sequential");
      assert.equal(first.tools.get("rex_agent_ping")?.executionMode, "sequential");

      // Active grandchild blocks manual completion and ping
      const shared = getSharedRuntimeState();
      shared.runningSubagents.set("grandchild", {
        id: "grandchild", name: "gc", rexSessionId: "s", blockId: "b", cwd: dir,
        sessionFile: join(dir, "gc.jsonl"), exitSidecarFile: join(dir, "gc.json"), sentinelFile: join(dir, "gc.done"),
        mode: "task", closeOnDone: true, lifecycle: createLifecycle(), abortController: new AbortController(),
      });
      const blockedByChild = await first.tools.get("rex_agent_done")!.execute("call", { summary: "early" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(blockedByChild.isError, true);
      assert.match(blockedByChild.content[0]?.text ?? "", /child subagents are still running/);
      const blockedPing = await first.tools.get("rex_agent_ping")!.execute("p", { message: "early" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(blockedPing.isError, true);
      shared.runningSubagents.clear();

      const doneRes = await first.tools.get("rex_agent_done")!.execute("call", { summary: "from-tool" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(doneRes.isError, undefined);
      assert.deepEqual(consumeExitSidecar(toolExit), {
        reason: "done", exitCode: 0, fromSidecar: true, keepOpen: false, summary: "from-tool",
      });

      // Simulate /reload in the SAME child process: fresh extension instance STILL refuses duplicate done/ping
      const reloaded = installChild();
      await reloaded.hooks.get("session_start")?.[0]({ reason: "reload" }, {
        hasUI: false, sessionManager: { getSessionFile: () => toolSession },
      });
      const afterReloadDone = await reloaded.tools.get("rex_agent_done")!.execute("call-2", { summary: "dup" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(afterReloadDone.isError, true);
      const afterReloadPing = await reloaded.tools.get("rex_agent_ping")!.execute("p-2", { message: "dup" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(afterReloadPing.isError, true);
      assert.equal(consumeExitSidecar(toolExit), null);

      setEnv({
        PI_REX_AGENT_ID: "child-2",
        PI_REX_AGENT_SESSION: join(dir, "cmd.jsonl"),
        PI_REX_AGENT_EXIT_FILE: commandExit,
        PI_REX_AGENT_MODE: "interactive",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });
      const second = installChild();
      const notices: string[] = [];
      await second.commands.get("rex-done")!.handler("from-command", {
        cwd: dir, shutdown() {}, hasUI: true,
        ui: { notify(text: string) { notices.push(text); } },
      });
      assert.deepEqual(consumeExitSidecar(commandExit), {
        reason: "done", exitCode: 0, fromSidecar: true, keepOpen: false, summary: "from-command",
      });
      assert.equal(notices[0], "Recorded completion for parent; requesting session shutdown.");

      setEnv({
        PI_REX_AGENT_ID: "child-3",
        PI_REX_AGENT_SESSION: join(dir, "ping.jsonl"),
        PI_REX_AGENT_EXIT_FILE: pingExit,
        PI_REX_AGENT_MODE: "task",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });
      const third = installChild();
      const help = await third.tools.get("rex_agent_ping")!.execute("ping", { message: " need guidance " }, undefined, undefined, { shutdown() {} });
      assert.equal(help.isError, undefined);
      assert.deepEqual(consumeExitSidecar(pingExit), {
        reason: "ping", exitCode: 0, fromSidecar: true, keepOpen: false, pingMessage: "need guidance",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detaches child on /new session switch, emits error for old run, and blocks new session from reporting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-child-switch-"));
    try {
      const originalSession = join(dir, "orig.jsonl");
      const newSession = join(dir, "switched.jsonl");
      const exitFile = join(dir, "exit-switch.json");
      setEnv({
        PI_REX_AGENT_ID: "child-switch",
        PI_REX_AGENT_SESSION: originalSession,
        PI_REX_AGENT_EXIT_FILE: exitFile,
        PI_REX_AGENT_MODE: "interactive",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });

      const beforeSwitch = installChild();
      await beforeSwitch.hooks.get("session_start")?.[0]({ reason: "startup" }, {
        hasUI: false, sessionManager: { getSessionFile: () => originalSession },
      });
      // Leaving via /new fires session_shutdown(reason: "new") -> emits explicit error sidecar for original run
      await beforeSwitch.hooks.get("session_shutdown")?.[0]({ reason: "new" });
      const switchErr = consumeExitSidecar(exitFile);
      assert.equal(switchErr?.reason, "error");
      assert.match(switchErr?.errorMessage ?? "", /left its managed session via \/new/);

      // New session instance starts with a different sessionFile -> refuses /rex-done and ignores agent_settled
      const afterSwitch = installChild();
      await afterSwitch.hooks.get("session_start")?.[0]({ reason: "new" }, {
        hasUI: false, sessionManager: { getSessionFile: () => newSession },
      });
      const doneAttempt = await afterSwitch.tools.get("rex_agent_done")!.execute("c", { summary: "wrong session" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(doneAttempt.isError, true);
      assert.match(doneAttempt.content[0]?.text ?? "", /no longer the managed Rex child session/);
      assert.equal(consumeExitSidecar(exitFile), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not poison completed state when sidecar write fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-write-fail-"));
    try {
      // Point exitFile at an existing directory so renameSync fails
      const dirAsExitFile = join(dir, "not-a-file");
      mkdirSync(dirAsExitFile);
      setEnv({
        PI_REX_AGENT_ID: "fail-write",
        PI_REX_AGENT_SESSION: join(dir, "child.jsonl"),
        PI_REX_AGENT_EXIT_FILE: dirAsExitFile,
        PI_REX_AGENT_MODE: "interactive",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });

      const child = installChild();
      const first = await child.tools.get("rex_agent_done")!.execute("c1", { summary: "try1" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(first.isError, true);
      assert.match(first.content[0]?.text ?? "", /Failed to record completion/);

      // Remove directory blocker; second attempt MUST succeed (completed was NOT poisoned!)
      rmSync(dirAsExitFile, { recursive: true, force: true });
      const second = await child.tools.get("rex_agent_done")!.execute("c2", { summary: "try2" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(second.isError, undefined);
      assert.deepEqual(consumeExitSidecar(dirAsExitFile), {
        reason: "done", exitCode: 0, fromSidecar: true, keepOpen: false, summary: "try2",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports non-exiting worktree ping that pauses auto-completion until /rex-done and honors prelude turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-wt-"));
    try {
      const exitFile = join(dir, "exit-wt.json");
      setEnv({
        PI_REX_AGENT_ID: "wt-1",
        PI_REX_AGENT_SESSION: join(dir, "wt.jsonl"),
        PI_REX_AGENT_EXIT_FILE: exitFile,
        PI_REX_AGENT_MODE: "task",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
        PI_REX_AGENT_WORKTREE: "1",
        PI_REX_AGENT_PRELUDE_TURNS: "1",
      });

      const { tools, hooks } = installChild();
      assert.deepEqual([...tools.keys()], ["rex_agent_done", "rex_agent_ping"]);
      let shutdowns = 0;
      const ctx = { cwd: dir, hasUI: false, shutdown() { shutdowns++; } };

      // Prelude turn does NOT auto-finalize
      await hooks.get("agent_settled")?.[0]({ aborted: false }, ctx);
      assert.equal(consumeExitSidecar(exitFile), null);

      // Two consecutive unconsumed worktree pings use unique FIFO files and do NOT overwrite each other
      const pingRes = await tools.get("rex_agent_ping")!.execute("p1", { message: "Need schema choice" }, undefined, undefined, ctx);
      const pingRes2 = await tools.get("rex_agent_ping")!.execute("p1b", { message: "Also need target env" }, undefined, undefined, ctx);
      assert.equal(pingRes.isError, undefined);
      assert.equal(pingRes2.isError, undefined);
      assert.equal(shutdowns, 0);
      assert.equal(consumeExitSidecar(exitFile), null);
      assert.deepEqual(consumePingSidecar(exitFile), {
        reason: "ping", exitCode: 0, fromSidecar: true, keepOpen: true, pingMessage: "Need schema choice",
      });
      assert.deepEqual(consumePingSidecar(exitFile), {
        reason: "ping", exitCode: 0, fromSidecar: true, keepOpen: true, pingMessage: "Also need target env",
      });
      assert.equal(consumePingSidecar(exitFile), null);

      // Subsequent agent_settled does NOT auto-submit done while paused for user
      await hooks.get("agent_settled")?.[0]({ aborted: false }, ctx);
      assert.equal(consumeExitSidecar(exitFile), null);

      // Even if a ping is still unread on the .ping channel, explicit rex_agent_done writes terminal exitFile without colliding
      await tools.get("rex_agent_ping")!.execute("p2", { message: "Another question" }, undefined, undefined, ctx);
      const doneRes = await tools.get("rex_agent_done")!.execute("d1", { summary: "Resolved and done" }, undefined, undefined, ctx);
      assert.equal(doneRes.isError, undefined);
      assert.equal(shutdowns, 0);
      assert.deepEqual(consumeExitSidecar(exitFile), {
        reason: "done", exitCode: 0, fromSidecar: true, keepOpen: true, summary: "Resolved and done",
      });
      assert.equal(consumePingSidecar(exitFile)?.pingMessage, "Another question");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses manual completion and reports error after 2 auto-repair retries when accept check keeps failing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-accept-"));
    try {
      const exitFile = join(dir, "exit-accept.json");
      setEnv({
        PI_REX_AGENT_ID: "child-accept",
        PI_REX_AGENT_SESSION: join(dir, "child.jsonl"),
        PI_REX_AGENT_EXIT_FILE: exitFile,
        PI_REX_AGENT_ACCEPT_CMD: "false",
        PI_REX_AGENT_MODE: "task",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });

      const { tools, commands, hooks, sentMessages } = installChild();
      const toolResult = await tools.get("rex_agent_done")!.execute("call", { summary: "nope" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      assert.equal(toolResult.isError, true);
      assert.equal(toolResult.content[0]?.text.includes("Cannot complete yet"), true);

      const notices: Array<{ text: string; level: string }> = [];
      await commands.get("rex-done")!.handler("nope", {
        cwd: dir, shutdown() {}, hasUI: true,
        ui: { notify(text: string, level: string) { notices.push({ text, level }); } },
      });
      assert.equal(notices[0]?.level, "error");
      assert.equal(notices[0]?.text.includes("Cannot complete yet"), true);
      assert.equal(consumeExitSidecar(exitFile), null);

      const agentEnd = hooks.get("agent_end")?.[0];
      const settled = hooks.get("agent_settled")?.[0];
      assert.ok(agentEnd && settled);
      let shutdowns = 0;
      const ctx = { cwd: dir, shutdown() { shutdowns++; } };
      await agentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] });
      await settled({ aborted: false }, ctx);
      await agentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] });
      await settled({ aborted: false }, ctx);
      assert.equal(sentMessages.length, 2);
      assert.equal(consumeExitSidecar(exitFile), null);

      await agentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] });
      await settled({ aborted: false }, ctx);
      assert.equal(sentMessages.length, 2);
      assert.equal(shutdowns, 0);
      const finalSidecar = consumeExitSidecar(exitFile);
      assert.equal(finalSidecar?.reason, "error");
      assert.equal(finalSidecar?.keepOpen, true);
      assert.match(finalSidecar?.errorMessage ?? "", /failed after 2 retries/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects truncated (stopReason=length), aborted, and missing assistant responses on auto-completion", async () => {
    assert.equal(buildCompletionSidecar([{ role: "assistant", stopReason: "length" }]).type, "error");
    assert.match(buildCompletionSidecar([{ role: "assistant", stopReason: "length" }]).errorMessage ?? "", /token limit/);
    assert.equal(buildCompletionSidecar([{ role: "assistant", stopReason: "aborted" }]).type, "error");
    assert.equal(buildCompletionSidecar([]).type, "error");
    assert.equal(buildCompletionSidecar([{ role: "assistant", stopReason: "stop" }]).type, "done");

    const dir = mkdtempSync(join(tmpdir(), "rex-done-length-"));
    try {
      const exitFile = join(dir, "exit-length.json");
      setEnv({
        PI_REX_AGENT_ID: "child-length",
        PI_REX_AGENT_SESSION: join(dir, "child.jsonl"),
        PI_REX_AGENT_EXIT_FILE: exitFile,
        PI_REX_AGENT_MODE: "task",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });
      const { hooks } = installChild();
      let shutdowns = 0;
      const ctx = { cwd: dir, shutdown() { shutdowns++; } };
      await hooks.get("agent_start")?.[0]();
      await hooks.get("agent_end")?.[0]({ messages: [{ role: "assistant", stopReason: "length" }] });
      await hooks.get("agent_settled")?.[0]({ aborted: false }, ctx);
      assert.equal(shutdowns, 0);
      const sidecar = consumeExitSidecar(exitFile);
      assert.equal(sidecar?.reason, "error");
      assert.equal(sidecar?.keepOpen, true);
      assert.match(sidecar?.errorMessage ?? "", /stopReason=length/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks /rex-done while busy, defers rex_agent_done until turn settles, and re-runs accept if sibling tools run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-defer-"));
    try {
      const flagFile = join(dir, "accept.ok");
      writeFileSync(flagFile, "ok\n");
      const exitFile = join(dir, "exit-defer.json");
      setEnv({
        PI_REX_AGENT_ID: "child-defer",
        PI_REX_AGENT_SESSION: join(dir, "child.jsonl"),
        PI_REX_AGENT_EXIT_FILE: exitFile,
        PI_REX_AGENT_ACCEPT_CMD: `test -f "${flagFile}"`,
        PI_REX_AGENT_MODE: "task",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });

      const { tools, commands, hooks, sentMessages } = installChild();
      const notices: Array<{ text: string; level: string }> = [];
      let shutdowns = 0;
      const ctx = {
        cwd: dir,
        hasUI: true,
        isIdle: () => true,
        shutdown() { shutdowns++; },
        ui: { notify(text: string, level: string) { notices.push({ text, level }); } },
      };

      // Agent starts a turn: manual /rex-done MUST be rejected while busy!
      await hooks.get("agent_start")?.[0]();
      await commands.get("rex-done")!.handler("too early", ctx);
      assert.equal(notices.at(-1)?.level, "error");
      assert.match(notices.at(-1)?.text ?? "", /still running/);
      assert.equal(consumeExitSidecar(exitFile), null);

      // Batch: [rex_agent_done, edit] -> rex_agent_done queues without publishing yet!
      await hooks.get("tool_execution_start")?.[0]({ toolName: "rex_agent_done" });
      const queued = await tools.get("rex_agent_done")!.execute("c1", { summary: "done summary" }, undefined, undefined, ctx);
      assert.equal(queued.isError, undefined);
      assert.match(queued.content[0]?.text ?? "", /Completion queued/);
      assert.equal(consumeExitSidecar(exitFile), null);
      await hooks.get("tool_execution_end")?.[0]();

      // Sibling tool runs AFTER rex_agent_done and breaks the accept condition!
      await hooks.get("tool_execution_start")?.[0]({ toolName: "edit" });
      rmSync(flagFile, { force: true });
      await hooks.get("tool_execution_end")?.[0]();

      await hooks.get("agent_end")?.[0]({ messages: [{ role: "assistant", stopReason: "stop" }] });
      await hooks.get("agent_settled")?.[0]({ aborted: false }, ctx);
      // Re-ran accept check and detected failure -> triggered retry instead of false green done!
      assert.equal(consumeExitSidecar(exitFile), null);
      assert.equal(sentMessages.length, 1);
      assert.match(sentMessages[0], /Tools ran after rex_agent_done/);
      assert.equal(shutdowns, 0);

      // Fix flag and finish cleanly on next turn
      writeFileSync(flagFile, "ok\n");
      await hooks.get("agent_start")?.[0]();
      await hooks.get("tool_execution_start")?.[0]({ toolName: "rex_agent_done" });
      const queued2 = await tools.get("rex_agent_done")!.execute("c2", { summary: "verified final" }, undefined, undefined, ctx);
      assert.equal(queued2.isError, undefined);
      await hooks.get("tool_execution_end")?.[0]();
      await hooks.get("agent_end")?.[0]({ messages: [{ role: "assistant", stopReason: "stop" }] });
      await hooks.get("agent_settled")?.[0]({ aborted: false }, ctx);
      assert.equal(shutdowns, 1);
      assert.deepEqual(consumeExitSidecar(exitFile), {
        reason: "done", exitCode: 0, fromSidecar: true, keepOpen: false, summary: "verified final",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("revokes queued rex_agent_done (even without accept) if a subsequent tool or LLM turn fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-revoke-"));
    try {
      // Case 1: subsequent sibling tool ends with isError=true (no accept configured)
      const exit1 = join(dir, "exit-tool-err.json");
      setEnv({
        PI_REX_AGENT_ID: "child-revoke-1",
        PI_REX_AGENT_SESSION: join(dir, "c1.jsonl"),
        PI_REX_AGENT_EXIT_FILE: exit1,
        PI_REX_AGENT_MODE: "task",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });
      const c1 = installChild();
      let shutdowns1 = 0;
      const ctx1 = { cwd: dir, shutdown() { shutdowns1++; } };
      await c1.hooks.get("agent_start")?.[0]();
      await c1.hooks.get("tool_execution_start")?.[0]({ toolName: "rex_agent_done" });
      await c1.tools.get("rex_agent_done")!.execute("d1", { summary: "claimed done" }, undefined, undefined, ctx1);
      await c1.hooks.get("tool_execution_end")?.[0]({ toolName: "rex_agent_done", isError: false });
      await c1.hooks.get("tool_execution_start")?.[0]({ toolName: "edit" });
      await c1.hooks.get("tool_execution_end")?.[0]({ toolName: "edit", isError: true });
      await c1.hooks.get("agent_end")?.[0]({ messages: [{ role: "assistant", stopReason: "stop" }] });
      await c1.hooks.get("agent_settled")?.[0]({ aborted: false }, ctx1);
      assert.equal(shutdowns1, 0);
      const sidecar1 = consumeExitSidecar(exit1);
      assert.equal(sidecar1?.reason, "error");
      assert.equal(sidecar1?.keepOpen, true);
      assert.match(sidecar1?.errorMessage ?? "", /Subsequent tool "edit" failed/);

      // Case 2: closing assistant turn ends with stopReason=error after rex_agent_done was queued
      const exit2 = join(dir, "exit-llm-err.json");
      setEnv({
        PI_REX_AGENT_ID: "child-revoke-2",
        PI_REX_AGENT_SESSION: join(dir, "c2.jsonl"),
        PI_REX_AGENT_EXIT_FILE: exit2,
        PI_REX_AGENT_MODE: "task",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });
      const c2 = installChild();
      let shutdowns2 = 0;
      const ctx2 = { cwd: dir, shutdown() { shutdowns2++; } };
      await c2.hooks.get("agent_start")?.[0]();
      await c2.hooks.get("tool_execution_start")?.[0]({ toolName: "rex_agent_done" });
      await c2.tools.get("rex_agent_done")!.execute("d2", { summary: "claimed done" }, undefined, undefined, ctx2);
      await c2.hooks.get("tool_execution_end")?.[0]({ toolName: "rex_agent_done", isError: false });
      await c2.hooks.get("agent_end")?.[0]({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "rate limit" }] });
      await c2.hooks.get("agent_settled")?.[0]({ aborted: false }, ctx2);
      assert.equal(shutdowns2, 0);
      const sidecar2 = consumeExitSidecar(exit2);
      assert.equal(sidecar2?.reason, "error");
      assert.match(sidecar2?.errorMessage ?? "", /rate limit/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("awaits child accept process-group termination in session_shutdown before resolving", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-shutdown-"));
    try {
      const pidFile = join(dir, "descendant.pid");
      const exitFile = join(dir, "exit-shutdown.json");
      setEnv({
        PI_REX_AGENT_ID: "child-shutdown",
        PI_REX_AGENT_SESSION: join(dir, "child.jsonl"),
        PI_REX_AGENT_EXIT_FILE: exitFile,
        PI_REX_AGENT_ACCEPT_CMD: `(trap '' TERM; exec >/dev/null 2>&1; exec sleep 30) & echo $! > "${pidFile}"; wait`,
        PI_REX_AGENT_ACCEPT_TIMEOUT_MS: "10000",
        PI_REX_AGENT_MODE: "interactive",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });

      const { tools, hooks } = installChild();
      const donePromise = tools.get("rex_agent_done")!.execute("c1", { summary: "s" }, undefined, undefined, {
        cwd: dir, shutdown() {},
      });
      const deadline = Date.now() + 3_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(existsSync(pidFile), "Expected child accept descendant pid file");
      const descendantPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);

      // Awaiting session_shutdown MUST wait for the TERM-ignoring descendant to be killed!
      await hooks.get("session_shutdown")?.[0]({ reason: "quit" });
      let alive = true;
      try {
        process.kill(descendantPid, 0);
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code !== "ESRCH";
      }
      assert.equal(alive, false, `Expected descendant pid ${descendantPid} to be dead when session_shutdown resolves`);
      const doneRes = await donePromise;
      assert.equal(doneRes.isError, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
