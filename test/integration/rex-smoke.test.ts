import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import {
  launchSubagent,
  resumeSubagent,
  REX_RESULT_MESSAGE_TYPE,
  type SubagentResultDetails,
  type SubagentRuntimeState,
} from "../../src/core/runner.ts";
import { readLaunchPolicy } from "../../src/core/session.ts";
import { writeChildLaunchScript, type RexSurfaceProvider, type SurfaceLaunchOptions } from "../../src/rex/surface.ts";

it("runs the Pi launch and resume scripts and delivers both completions", async () => {
  const root = mkdtempSync(join(tmpdir(), "rex-smoke-"));
  const savedPath = process.env.PATH;
  const savedPiBin = process.env.PI_BIN;
  const runtime: SubagentRuntimeState = { runningSubagents: new Map(), heldDeliveries: [] };
  try {
    writeFileSync(join(root, "pi"), [
      "#!/bin/bash",
      'test -z "${PI_REX_AGENT_STALE+x}" || exit 12',
      'test "$PI_REX_AGENT_MODE" = task || exit 13',
      'test "$PI_REX_AGENT_SESSION" = "$2" || exit 14',
      'test "$5" = --name || exit 15',
      'printf \'{"type":"session"}\\n\' > "$PI_REX_AGENT_SESSION"',
      'printf \'{"type":"done","summary":"finished %s"}\\n\' "$PI_REX_AGENT_NAME" > "$PI_REX_AGENT_SESSION.exit"',
    ].join("\n"), { mode: 0o700 });
    process.env.PATH = root;
    delete process.env.PI_BIN;

    const config = defaultRexAgentsConfig();
    config.models.worker = { model: "test/worker", thinking: "high" };
    const closed: string[] = [];
    let blocks = 0;
    const deps = {
      config,
      runtime,
      agentDir: root,
      childEntryPath: join(root, "child.ts"),
      surface: {
        async launchSurface(options: SurfaceLaunchOptions) {
          writeChildLaunchScript({ ...options, unsetOsc7577: true });
          execFileSync("/bin/bash", [options.scriptPath], {
            env: { ...process.env, PATH: "/missing", PI_REX_AGENT_STALE: "stale" },
          });
          return { sessionId: "s1", windowId: "w1", blockId: `b${++blocks}`, worktreeSession: false };
        },
        async inspectBlock() { assert.fail("File completion should bypass Rex inspection"); },
        async readScreen() { assert.fail("Successful completion should not capture the screen"); },
        async closeBlock(_sessionId: string, blockId: string) {
          closed.push(blockId);
        },
      } as unknown as RexSurfaceProvider,
    };
    const ctx = {
      cwd: root,
      model: { provider: "test", id: "model" },
      sessionManager: {
        getSessionFile: () => join(root, "parent.jsonl"),
        getSessionId: () => "parent",
      },
    } as unknown as ExtensionContext;
    const pi = { getThinkingLevel: () => "low" } as unknown as ExtensionAPI;

    const launched = await launchSubagent(deps, ctx, pi, { name: "smoke", agent: "worker", task: "Test launch", tools: "read" });
    assert.equal(launched.model, "test/worker");
    assert.equal(launched.thinking, "high");
    await assertCompletion(launched, "finished smoke");
    assert.equal(readLaunchPolicy(launched.sessionFile).tools, "read,rex_agent_done,rex_agent_ping");

    const resumed = await resumeSubagent(deps, ctx, pi, { sessionPath: launched.sessionFile, message: "Test resume" });
    await assertCompletion(resumed, "finished Resume");
    assert.equal(resumed.sessionFile, launched.sessionFile);
    assert.deepEqual(closed, [launched.blockId, resumed.blockId]);
  } finally {
    for (const child of runtime.runningSubagents.values()) child.abortController.abort();
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = savedPiBin;
    rmSync(root, { recursive: true, force: true });
  }

  async function assertCompletion(run: { id: string; sessionFile: string }, summary: string): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const delivery = runtime.heldDeliveries.shift();
    assert.equal(delivery?.customType, REX_RESULT_MESSAGE_TYPE);
    const details = delivery?.details as SubagentResultDetails;
    assert.equal(details.id, run.id);
    assert.equal(details.outcome, "completed");
    assert.equal(details.summary, summary);
    assert.equal(existsSync(`${run.sessionFile}.exit`), false);
    assert.equal(runtime.runningSubagents.size, 0);
  }
});
