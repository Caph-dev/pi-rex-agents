import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { launchSubagent } from "../../src/core/launch.ts";
import { cleanupRuntimeOnShutdown, createRuntimeState, REX_RESULT_MESSAGE_TYPE, type SubagentResultDetails } from "../../src/core/runtime.ts";
import { readLaunchPolicy } from "../../src/core/session.ts";
import { createNodeRexExecutor, RexClient } from "../../src/rex/client.ts";
import { RexSurfaceProvider } from "../../src/rex/surface.ts";

it("runs and resumes stubbed Pi in live Rex blocks with environment hygiene and completion cleanup", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "rex-smoke-"));
  const savedEnv = { PATH: process.env.PATH, REX_BLOCK: process.env.REX_BLOCK, PI_BIN: process.env.PI_BIN };
  const runtime = createRuntimeState();
  runtime.liveSessionId = "parent";
  const deliveries: { customType: string; content: string; details: SubagentResultDetails }[] = [];
  runtime.liveApi = {
    sendMessage(message: (typeof deliveries)[number], options: { triggerTurn?: boolean }) {
      if (options.triggerTurn) deliveries.push(message);
    },
  } as unknown as ExtensionAPI;
  const client = new RexClient();
  const executor = createNodeRexExecutor();
  let injectedEnvironments = 0;
  const surface = new RexSurfaceProvider({ state: runtime, client: new RexClient({
    exec(args, options) {
      if (args.at(-2) === "session.new_window" && options?.stdin) {
        // Seed the real child process with a stale environment before the generated script runs.
        const payload = JSON.parse(options.stdin);
        const block = payload.layout.block.options;
        block.command = [
          "/usr/bin/env", "PATH=/missing", "PI_REX_AGENT_STALE=stale", "PI_REX_AGENT_ACCEPT_CMD=stale",
          "PI_DENY_TOOLS=stale", "OSC7577_TOKEN=stale", ...block.command,
        ];
        injectedEnvironments += 1;
        options = { ...options, stdin: JSON.stringify(payload) };
      }
      return executor.exec(args, options);
    },
  }) });
  let sessionId: string | undefined;
  try {
    const created = await client.apiCall<{ session_id: string; initial_windows: Array<{ block_ids: string[] }> }>(
      undefined, "session.create", {
        label: "pi-rex-agents-smoke",
        initial_windows: [{ layout: { block: {
          flavor: "com.superlogical.terminal.shell", options: { cwd: root },
        } } }],
      },
    );
    sessionId = created.session_id;
    const parentBlock = created.initial_windows[0]?.block_ids[0];
    assert.ok(sessionId && parentBlock);
    process.env.REX_BLOCK = parentBlock;
    const launchPath = `${root}:${savedEnv.PATH ?? ""}`;
    process.env.PATH = launchPath;
    delete process.env.PI_BIN;

    writeFileSync(join(root, "pi"), [
      "#!/bin/bash",
      'test -z "${PI_REX_AGENT_STALE+x}${PI_REX_AGENT_ACCEPT_CMD+x}${OSC7577_TOKEN+x}" || exit 12',
      'test "$PI_DENY_TOOLS" = rex_agent,rex_agent_list,rex_agent_stop,rex_worktree_remove || exit 13',
      'test "$PI_REX_AGENT_MODE" = task && test "$PI_REX_AGENT_SESSION" = "$2" || exit 14',
      'test "$5" = --name && test "$7" = --tools || exit 15',
      'test "$8" = read,bash,edit,write,grep,find,ls,rex_agent_done,rex_agent_ping || exit 16',
      'printf "%s\\n%s\\n" "$REX_BLOCK" "$PATH" > "$PI_REX_AGENT_ID.env"',
      'printf \'{"type":"session"}\\n\' > "$PI_REX_AGENT_SESSION"',
      'printf \'{"type":"done","summary":"finished %s"}\\n\' "$PI_REX_AGENT_NAME" > "$PI_REX_AGENT_EXIT_FILE.tmp"',
      '/bin/mv "$PI_REX_AGENT_EXIT_FILE.tmp" "$PI_REX_AGENT_EXIT_FILE"',
    ].join("\n") + "\n", { mode: 0o700 });
    const config = defaultRexAgentsConfig();
    config.models.worker = { model: "test/worker", thinking: "high" };
    config.panes.mode = "tab";
    const deps = { config, runtime, surface, agentDir: root, childEntryPath: join(root, "child.ts") };
    const ctx = {
      cwd: root,
      model: { provider: "test", id: "parent" },
      sessionManager: { getSessionFile: () => join(root, "parent.jsonl"), getSessionId: () => "parent" },
    } as unknown as ExtensionContext;
    const pi = { getThinkingLevel: () => "low" } as unknown as ExtensionAPI;

    const launched = await launchSubagent(deps, ctx, pi, { name: "smoke", agent: "worker", task: "Test launch" });
    assert.equal(launched.model, "test/worker");
    assert.equal(launched.thinking, "high");
    await assertCompletion(launched, "finished smoke");
    assert.equal(readLaunchPolicy(launched.sessionFile).tools, "read,bash,edit,write,grep,find,ls,rex_agent_done,rex_agent_ping");
    const resumed = await launchSubagent(deps, ctx, pi, { resumeSession: launched.sessionFile, task: "Test resume" });
    assert.equal(resumed.sessionFile, launched.sessionFile);
    assert.notEqual(resumed.blockId, launched.blockId);
    assert.equal(resumed.name, "worker");
    await assertCompletion(resumed, "finished worker");
    assert.equal(injectedEnvironments, 2);
    assert.equal(runtime.heldDeliveries.length, 0);
    assert.equal((await surface.inspectBlock(sessionId, parentBlock)).kind, "present");

    async function assertCompletion(run: typeof launched, summary: string) {
      assert.equal(run.rexSessionId, sessionId);
      const deadline = Date.now() + 8_000;
      while (!deliveries.length && Date.now() < deadline) await sleep(50);
      assert.equal(deliveries.length, 1);
      const delivery = deliveries.shift()!;
      assert.equal(delivery.customType, REX_RESULT_MESSAGE_TYPE);
      const details = delivery.details;
      assert.equal(details.id, run.id);
      assert.equal(details.outcome, "completed", delivery.content);
      assert.equal(details.summary, summary);
      assert.equal(readFileSync(join(root, `${run.id}.env`), "utf8"), `${run.blockId}\n${launchPath}\n`);
      assert.equal(process.env.PATH, launchPath);
      assert.equal(existsSync(join(root, "artifacts", "parent", `exit-${run.id}.json`)), false);
      assert.equal(runtime.runningSubagents.size, 0);
      assert.equal((await surface.inspectBlock(run.rexSessionId, run.blockId)).kind, "missing");
    }
  } finally {
    cleanupRuntimeOnShutdown(undefined, runtime);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      if (sessionId) {
        await client.killSession(sessionId);
        assert.ok(!(await client.listSessions()).some((item) => item.session_id === sessionId));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
