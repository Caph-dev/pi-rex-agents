import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { confirmBlockEnded } from "../../src/core/completion.ts";
import { createRuntimeState } from "../../src/core/runtime.ts";
import {
  classifyRexErrorText, createNodeRexExecutor, inspectRexBlock, RexClient, RexCliError,
  type RexExecOptions, type RexExecutor,
} from "../../src/rex/client.ts";
import { RexSurfaceProvider } from "../../src/rex/surface.ts";

interface RecordedCall {
  args: string[];
  stdin?: string;
}

function createFakeRex(handler: (args: string[], stdin?: string) => { stdout?: string; stderr?: string; exitCode?: number }) {
  const calls: RecordedCall[] = [];
  const executor: RexExecutor = {
    async exec(args: readonly string[], options?: RexExecOptions) {
      const copied = [...args];
      calls.push({ args: copied, stdin: options?.stdin });
      const res = handler(copied, options?.stdin);
      const exitCode = res.exitCode ?? 0;
      if (exitCode !== 0) {
        const stderr = res.stderr ?? "error";
        throw new RexCliError(stderr, classifyRexErrorText(stderr), { exitCode, stderr });
      }
      return {
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        exitCode: 0,
      };
    },
  };
  return { client: new RexClient(executor), calls };
}

describe("RexClient process inspection", () => {
  it("only calls process and handles live, exited, missing, and unavailable blocks", async () => {
    const replies = [
      { stdout: JSON.stringify({ foreground: { name: "pi" }, last_exit: null }) },
      { stdout: JSON.stringify({ last_exit: { exit_code: 7 } }) },
      { stdout: JSON.stringify({ last_exit: 0 }) },
      { exitCode: 1, stderr: "no such session" },
      { exitCode: 2, stderr: "connection refused" },
      { stdout: "not json" },
    ];
    const { client, calls } = createFakeRex(() => replies.shift()!);
    const inspect = () => inspectRexBlock(client, "s1", "b1");
    const alive = await inspect();
    assert.ok(alive.kind === "present" && alive.alive && !alive.ended);
    assert.equal(alive.foregroundName, "pi");
    const exited = await inspect();
    assert.ok(exited.kind === "present" && exited.ended && !exited.alive);
    assert.equal(exited.exitCode, 7);
    const exitedZero = await inspect();
    assert.ok(exitedZero.kind === "present" && exitedZero.ended);
    assert.equal(exitedZero.exitCode, 0);
    assert.deepEqual(await inspect(), { kind: "missing" });
    assert.deepEqual(await inspect(), { kind: "unavailable", error: "connection refused" });
    assert.equal((await inspect()).kind, "unavailable");
    assert.deepEqual(calls.map(({ args }) => args), Array.from({ length: 6 }, () => ["block", "call", "-s", "s1", "-b", "b1", "process"]));
  });

  it("pipes input and classifies nonzero exit, timeout, and abort", async () => {
    const executor = createNodeRexExecutor(() => process.execPath);
    const echo = await executor.exec(["-e", 'process.stdin.pipe(process.stdout)'], { stdin: "hello\n" });
    assert.deepEqual(echo, { exitCode: 0, stdout: "hello\n", stderr: "" });
    await assert.rejects(executor.exec(["-e", 'console.error("no matching block"); process.exit(3)']), {
      kind: "block_not_found", exitCode: 3,
    });
    assert.equal(classifyRexErrorText("not_found"), "not_found");
    assert.equal(classifyRexErrorText('not_found: method "process" not found'), "error");
    assert.equal(classifyRexErrorText("unknown session.view method"), "error");
    assert.equal(classifyRexErrorText("unknown session command: view"), "error");
    assert.equal(classifyRexErrorText("unknown session method: view"), "error");
    assert.equal(classifyRexErrorText("unknown block method: process"), "error");
    assert.equal(classifyRexErrorText("unknown block command: process"), "error");
    assert.equal(classifyRexErrorText("bad_request: unknown session option"), "bad_request");
    assert.equal(classifyRexErrorText("unknown session option"), "error");
    assert.equal(classifyRexErrorText("no such session method: view"), "error");
    assert.equal(classifyRexErrorText("no such block command: process"), "error");
    assert.equal(classifyRexErrorText("unknown session s1"), "session_not_found");
    assert.equal(classifyRexErrorText("unknown block b1"), "block_not_found");
    const long = ["-e", "setInterval(() => {}, 1_000)"];
    await assert.rejects(executor.exec(long, { timeoutMs: 20 }), { kind: "timeout" });
    const controller = new AbortController();
    const running = executor.exec(long, { signal: controller.signal });
    controller.abort();
    await assert.rejects(running, { kind: "aborted" });
  });
});

describe("RexSurfaceProvider placement, launch & control", () => {
  let tempDir: string;
  let origRexBlock: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-surface-test-"));
    origRexBlock = process.env.REX_BLOCK;
    process.env.REX_BLOCK = "block:parent-1";
  });

  afterEach(() => {
    if (origRexBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = origRexBlock;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("places grouped blocks up to maxPerTab=2 and opens a second Agents tab for the 3rd", async () => {
    let winSeq = 0;
    let blockSeq = 0;
    const windows = new Map<string, string[]>();

    const { client, calls } = createFakeRex((args, stdin) => {
      if (args[0] === "whoami") {
        return { stdout: JSON.stringify({ session_id: "session:s1", block_id: "block:parent-1" }) };
      }
      if (args[0] === "api" && args[1] === "call") {
        const method = args[4];
        const body = stdin ? JSON.parse(stdin) : {};
        if (method === "session.view") {
          return {
            stdout: JSON.stringify({
              session_id: "session:s1",
              windows: [...windows.entries()].map(([window_id, blockIds]) => ({
                window_id,
                layers: [{ layer_id: "l1", blocks: blockIds.map((block_id) => ({ block_id })) }],
              })),
            }),
          };
        }
        if (method === "session.new_window") {
          winSeq += 1;
          blockSeq += 1;
          const wid = `window:w${winSeq}`;
          const bid = `block:b${blockSeq}`;
          windows.set(wid, [bid]);
          assert.equal(body.focus, false);
          assert.equal(body.window_label, "Agents");
          assert.deepEqual(body.layout.block.options.exit, { on_completion: false });
          return { stdout: JSON.stringify({ window_id: wid, block_ids: [bid], revision: winSeq }) };
        }
        if (method === "session.new_split") {
          blockSeq += 1;
          const bid = `block:b${blockSeq}`;
          for (const [, list] of windows.entries()) {
            if (list.includes(body.anchor_id)) {
              list.push(bid);
            }
          }
          assert.equal(body.focus, false);
          assert.equal(body.direction, "horizontal");
          return { stdout: JSON.stringify({ anchor_id: body.anchor_id, block_ids: [bid], split_ids: ["sp1"], revision: 9 }) };
        }
      }
      return { stdout: "{}" };
    });

    const state = createRuntimeState();
    const surface = new RexSurfaceProvider({ client, state });
    const reloaded = new RexSurfaceProvider({ client, state });
    const paneCfg = { mode: "grouped" as const, direction: "right" as const, maxPerTab: 2 };

    const r1 = await surface.launchSurface(
      { name: "a1", cwd: tempDir, scriptPath: join(tempDir, "s1.sh"), scriptPreamble: "", command: "echo 1" },
      paneCfg,
    );
    const r2 = await reloaded.launchSurface(
      { name: "a2", cwd: tempDir, scriptPath: join(tempDir, "s2.sh"), scriptPreamble: "", command: "echo 2" },
      paneCfg,
    );
    const r3 = await surface.launchSurface(
      { name: "a3", cwd: tempDir, scriptPath: join(tempDir, "s3.sh"), scriptPreamble: "", command: "echo 3" },
      paneCfg,
    );

    assert.equal(r1.windowId, "window:w1");
    assert.equal(r2.windowId, "window:w1");
    assert.equal(r3.windowId, "window:w2");

    const script1 = readFileSync(join(tempDir, "s1.sh"), "utf8");
    assert.ok(script1.includes("unset OSC7577_TOKEN"));
    assert.ok(calls.some((c) => c.args.includes("session.new_split")));
  });

  it("creates a dedicated worktree session with the standard command block and keeps OSC7577_TOKEN", async () => {
    let createdPayload: Record<string, unknown> | undefined;
    const { client } = createFakeRex((args, stdin) => {
      if (args[0] === "api" && args[1] === "call" && args[2] === "session.create") {
        createdPayload = JSON.parse(stdin ?? "{}");
        return {
          stdout: JSON.stringify({
            session_id: "session:wt-1",
            initial_windows: [{ window_id: "window:wt-w1", block_ids: ["block:wt-b1"] }],
          }),
        };
      }
      return { stdout: "{}" };
    });

    const surface = new RexSurfaceProvider({ client, state: createRuntimeState() });
    const scriptPath = join(tempDir, "wt.sh");
    const res = await surface.launchSurface(
      {
        name: "wt-feat",
        cwd: tempDir,
        scriptPath,
        scriptPreamble: "export LAUNCH_TEST=1",
        command: "pi",
        worktreeSession: true,
        sessionLabel: "repo-feat",
      },
      { mode: "grouped", direction: "right", maxPerTab: 4 },
    );

    assert.equal(res.sessionId, "session:wt-1");
    assert.equal(res.worktreeSession, true);
    assert.equal(createdPayload?.label, "repo-feat");
    assert.deepEqual(createdPayload?.initial_windows, [{
      window_label: "wt-feat",
      layout: {
        block: {
          flavor: "com.superlogical.terminal.shell",
          label: "wt-feat",
          options: { cwd: tempDir, command: ["/bin/bash", scriptPath], exit: { on_completion: false } },
        },
      },
    }]);
    const script = readFileSync(scriptPath, "utf8");
    assert.ok(!script.includes("unset OSC7577_TOKEN"));
  });

  it("enforces allowOutsideRex on worktree launches and surfaces real errors in checkAvailability", async () => {
    delete process.env.REX_BLOCK;
    const { client, calls } = createFakeRex(() => ({ exitCode: 1, stderr: "connection refused" }));
    const surface = new RexSurfaceProvider({ client, state: createRuntimeState(), allowOutsideRex: false });

    const availability = await surface.checkAvailability();
    assert.equal(availability.ok, false);
    if (!availability.ok) assert.match(availability.error, /Not running inside Rex/);

    await assert.rejects(
      () => surface.launchSurface(
        { name: "wt", cwd: tempDir, scriptPath: join(tempDir, "wt.sh"), scriptPreamble: "", command: "pi", worktreeSession: true },
        { mode: "grouped", direction: "right", maxPerTab: 4 },
      ),
      /Not running inside Rex/,
    );
    assert.equal(calls.length, 0);

    process.env.REX_BLOCK = "block:parent-1";
    const daemonDown = await surface.checkAvailability();
    assert.equal(daemonDown.ok, false);
    if (!daemonDown.ok) assert.match(daemonDown.error, /connection refused/);
  });

  it("sends 'escape' via rex send-key on interrupt and ignores missing block on close", async () => {
    const { client, calls } = createFakeRex((args) => {
      if (args[0] === "block" && args[1] === "close") {
        return { exitCode: 1, stderr: "not_found: no matching block" };
      }
      return { stdout: "{}" };
    });
    const surface = new RexSurfaceProvider({ client, state: createRuntimeState() });
    await surface.sendEscape("session:s1", "block:b1");
    await surface.closeBlock("session:s1", "block:b1");

    assert.deepEqual(calls[0].args, ["send-key", "-s", "session:s1", "-b", "block:b1", "escape"]);
  });

  it("a failed launch ends with a /rex-doctor diagnostic hint", async () => {
    delete process.env.REX_BLOCK;
    const { client } = createFakeRex(() => ({ stdout: "{}" }));
    const surface = new RexSurfaceProvider({ client });
    await assert.rejects(
      () =>
        surface.launchSurface(
          { name: "scout", cwd: tempDir, scriptPath: join(tempDir, "fail.sh"), scriptPreamble: "", command: "echo hi" },
          { mode: "grouped", direction: "right", maxPerTab: 4 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Not running inside Rex/);
        assert.equal(error.message.trim().split("\n").at(-1), "Run /rex-doctor to diagnose.");
        return true;
      },
    );
  });

  it("inspects all blocks across a Rex session and preserves split blockId if sessionView fails", async () => {
    const { client } = createFakeRex((args) => {
      if (args[0] === "whoami") {
        return { stdout: JSON.stringify({ session_id: "session:s1", block_id: "block:parent-1" }) };
      }
      if (args[0] === "api" && args[1] === "call" && args[4] === "session.new_split") {
        return { stdout: JSON.stringify({ block_ids: ["block:split-new"] }) };
      }
      if (args[0] === "api" && args[1] === "call" && args[4] === "session.view") {
        const sid = args[3];
        if (sid === "session:s1") return { exitCode: 1, stderr: "transient view timeout" };
        if (sid === "session:missing") return { exitCode: 1, stderr: "no such session" };
        if (sid === "session:down") return { exitCode: 1, stderr: "connection refused" };
        return {
          stdout: JSON.stringify({
            session_id: sid,
            windows: [
              { window_id: "w1", layers: [{ blocks: [{ block_id: "b1" }, { block_id: "b2" }] }] },
            ],
          }),
        };
      }
      if (args[0] === "block" && args[1] === "call" && args[6] === "process") {
        const bid = args[5];
        if (bid === "b1") return { stdout: JSON.stringify({ last_exit: 0 }) };
        return { stdout: JSON.stringify({ foreground: { name: "pi" }, last_exit: null }) };
      }
      return { stdout: "{}" };
    });
    const surface = new RexSurfaceProvider({ client, state: createRuntimeState() });

    // Split launch survives transient sessionView failure without losing the created blockId
    const split = await surface.launchSurface(
      { name: "s", cwd: tempDir, scriptPath: join(tempDir, "split.sh"), scriptPreamble: "", command: "pi" },
      { mode: "split", direction: "right", maxPerTab: 4 },
    );
    assert.equal(split.blockId, "block:split-new");
    assert.equal(split.windowId, "");

    const multi = await surface.inspectSessionBlocks("session:wt-multi");
    assert.equal(multi.ok, true);
    if (multi.ok) {
      assert.equal(multi.blocks.length, 2);
      assert.equal(multi.blocks[0].blockId, "b1");
      assert.equal(multi.blocks[0].inspection.kind, "present");
      assert.equal(multi.blocks[1].blockId, "b2");
      assert.equal(multi.blocks[1].inspection.kind === "present" && multi.blocks[1].inspection.alive, true);
    }

    assert.deepEqual(await surface.inspectSessionBlocks("session:missing"), { ok: true, blocks: [] });
    const down = await surface.inspectSessionBlocks("session:down");
    assert.equal(down.ok, false);
  });

  it("never kills session on partial/malformed create, rejects method-not-found and mismatched session_id views", async () => {
    const killed: string[] = [];
    const { client } = createFakeRex((args) => {
      if (args[0] === "whoami") {
        return { stdout: JSON.stringify({ session_id: "session:s1", block_id: "block:parent-1" }) };
      }
      if (args[0] === "api" && args[1] === "call" && args[2] === "session.create") {
        return { stdout: JSON.stringify({ session_id: "session:partial-only", initial_windows: [{ block_ids: "block:not-an-array" }] }) };
      }
      if (args[0] === "api" && args[1] === "call" && args[4] === "session.new_window") {
        return { stdout: JSON.stringify({ window_id: "w1", block_ids: "block:string-not-array" }) };
      }
      if (args[0] === "api" && args[1] === "call" && args[4] === "session.new_split") {
        return { stdout: JSON.stringify({ block_ids: ["   "] }) };
      }
      if (args[0] === "kill") {
        killed.push(args[1] ?? "");
        return { stdout: "{}" };
      }
      if (args[0] === "api" && args[1] === "call" && args[4] === "session.view") {
        const sid = args[3];
        if (sid === "session:empty-obj") return { stdout: "{}" };
        if (sid === "session:bad-layer") return { stdout: JSON.stringify({ windows: [{ window_id: "w1" }] }) };
        if (sid === "session:method-missing") return { exitCode: 1, stderr: "method not found: session.view" };
        if (sid === "session:unknown-method") return { exitCode: 1, stderr: "unknown session.view method" };
        if (sid === "session:unknown-cmd") return { exitCode: 1, stderr: "unknown session command: view" };
        if (sid === "session:unknown-session-method") return { exitCode: 1, stderr: "unknown session method: view" };
        if (sid === "session:bad-opt") return { exitCode: 1, stderr: "bad_request: unknown session option" };
        if (sid === "session:wrong-id") return { stdout: JSON.stringify({ session_id: "session:OTHER", windows: [] }) };
        return { stdout: JSON.stringify({ session_id: sid, windows: [] }) };
      }
      if (args[0] === "block" && args[1] === "call" && args[6] === "process") {
        const bid = args[5];
        if (bid === "block:quoted-method") return { exitCode: 1, stderr: 'not_found: method "process" not found' };
        if (bid === "block:bare-not-found") return { exitCode: 1, stderr: "not_found" };
        if (bid === "block:unknown-method") return { exitCode: 1, stderr: "unknown block method: process" };
        if (bid === "block:unknown-cmd") return { exitCode: 1, stderr: "unknown block command: process" };
        return { exitCode: 1, stderr: "method not found: process" };
      }
      throw new Error(`Unexpected rex args in test fixture: ${args.join(" ")}`);
    });
    const surface = new RexSurfaceProvider({ client, state: createRuntimeState() });

    // Partial/malformed session.create (block_ids is string, not array!) MUST NOT accept "b", MUST NOT call `rex kill`,
    // and preserves partialSessionId
    await assert.rejects(
      () => surface.launchSurface(
        { name: "wt", cwd: tempDir, scriptPath: join(tempDir, "wt.sh"), scriptPreamble: "", command: "pi", worktreeSession: true },
        { mode: "grouped", direction: "right", maxPerTab: 4 },
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.cause instanceof RexCliError);
        assert.equal(error.cause.partialSessionId, "session:partial-only");
        return true;
      },
    );
    assert.deepEqual(killed, []);

    // Malformed block_ids in session.new_window and session.new_split fail closed instead of extracting "b" or whitespace
    await assert.rejects(
      () => surface.launchSurface(
        { name: "win", cwd: tempDir, scriptPath: join(tempDir, "win.sh"), scriptPreamble: "", command: "pi" },
        { mode: "tab", direction: "right", maxPerTab: 4 },
      ),
      /incomplete IDs/,
    );
    await assert.rejects(
      () => surface.launchSurface(
        { name: "sp", cwd: tempDir, scriptPath: join(tempDir, "sp.sh"), scriptPreamble: "", command: "pi" },
        { mode: "split", direction: "right", maxPerTab: 4 },
      ),
      /no block ID/,
    );

    // Malformed session.view, method-unavailable errors, and mismatched session_id MUST fail closed!
    assert.equal((await surface.inspectSessionBlocks("session:empty-obj")).ok, false);
    assert.equal((await surface.inspectSessionBlocks("session:bad-layer")).ok, false);
    assert.equal((await surface.inspectSessionBlocks("session:method-missing")).ok, false);
    assert.equal((await surface.inspectSessionBlocks("session:unknown-method")).ok, false);
    assert.equal((await surface.inspectSessionBlocks("session:unknown-cmd")).ok, false);
    assert.equal((await surface.inspectSessionBlocks("session:unknown-session-method")).ok, false);
    assert.equal((await surface.inspectSessionBlocks("session:bad-opt")).ok, false);
    const wrongId = await surface.inspectSessionBlocks("session:wrong-id");
    assert.equal(wrongId.ok, false);
    if (!wrongId.ok) assert.match(wrongId.error, /expected session session:wrong-id, got session:OTHER/);
    // Legitimate empty windows array still succeeds
    assert.deepEqual(await surface.inspectSessionBlocks("session:legit-empty"), { ok: true, blocks: [] });

    // Method/command/option-unavailable and bare generic "not_found" on block inspection
    // MUST return unavailable and confirmBlockEnded=false!
    for (const bid of [
      "block:b1",
      "block:quoted-method",
      "block:bare-not-found",
      "block:unknown-method",
      "block:unknown-cmd",
    ]) {
      const insp = await surface.inspectBlock("session:s1", bid);
      assert.equal(insp.kind, "unavailable");
      const ended = await confirmBlockEnded({
        rexSessionId: "session:s1",
        blockId: bid,
        inspectBlock: (sid, b) => surface.inspectBlock(sid, b),
      });
      assert.equal(ended, false);
    }
  });
});
