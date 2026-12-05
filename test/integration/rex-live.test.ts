import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { waitForCompletion } from "../../src/core/completion.ts";
import { inspectRexBlock, RexClient } from "../../src/rex/client.ts";
import { RexSurfaceProvider } from "../../src/rex/surface.ts";

describe("Live Rex server integration (isolated disposable session)", () => {
  const client = new RexClient();
  let testSessionId: string | undefined;
  let origRexBlock: string | undefined;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-live-int-"));
    origRexBlock = process.env.REX_BLOCK;

    const created = await client.apiCall<{
      session_id: string;
      initial_windows?: Array<{ window_id: string; block_ids: string[] }>;
    }>(undefined, "session.create", {
      label: "pi-rex-agents-test",
      initial_windows: [
        {
          window_label: "main",
          layout: {
            block: {
              flavor: "com.superlogical.terminal.shell",
              label: "parent-sim",
              options: { cwd: tempDir },
            },
          },
        },
      ],
    });

    testSessionId = created.session_id;
    const parentBlockId = created.initial_windows?.[0]?.block_ids?.[0];
    assert.ok(testSessionId);
    assert.ok(parentBlockId);
    process.env.REX_BLOCK = parentBlockId;

    const g = globalThis as Record<symbol, Map<string, unknown> | undefined>;
    g[Symbol.for("pi-rex-agents:agents-windows")]?.clear();
  });

  afterEach(async () => {
    if (origRexBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = origRexBlock;

    if (testSessionId) {
      await client.killSession(testSessionId).catch(() => {});
      const sessions = await client.listSessions().catch(() => []);
      assert.equal(
        sessions.some((s) => s.session_id === testSessionId),
        false,
        `Disposable Rex session ${testSessionId} was not cleaned up`,
      );
      testSessionId = undefined;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates grouped Agents windows (maxPerTab=2), captures exit code, and sends Escape", async () => {
    const surface = new RexSurfaceProvider({ client });
    const paneConfig = { mode: "grouped" as const, direction: "right" as const, maxPerTab: 2 };

    // 1. Direct command launch with exit.on_completion=false
    const l1 = await surface.launchSurface(
      {
        name: "live-worker-1",
        cwd: tempDir,
        scriptPath: join(tempDir, "run1.sh"),
        scriptPreamble: "",
        command: 'echo "HELLO_REX_LIVE"\nsleep 0.1\nexit 7',
      },
      paneConfig,
    );

    const l2 = await surface.launchSurface(
      {
        name: "live-worker-2",
        cwd: tempDir,
        scriptPath: join(tempDir, "run2.sh"),
        scriptPreamble: "",
        command: "sleep 30",
      },
      paneConfig,
    );

    // 3rd launch must overflow to a second Agents window because maxPerTab=2
    const l3 = await surface.launchSurface(
      {
        name: "live-worker-3",
        cwd: tempDir,
        scriptPath: join(tempDir, "run3.sh"),
        scriptPreamble: "",
        command: "echo TAB2 && sleep 5",
      },
      paneConfig,
    );

    assert.equal(l1.sessionId, testSessionId);
    assert.equal(l2.windowId, l1.windowId);
    assert.notEqual(l3.windowId, l1.windowId);

    // A real process exit without a completion file is reported as an error.
    const signal = AbortSignal.timeout(8_000);
    const completion = await waitForCompletion(signal, {
      intervalMs: 120,
      inspectBlock: () => inspectRexBlock(client, testSessionId, l1.blockId, { signal }),
    });
    assert.equal(completion.reason, "error");
    assert.equal(completion.exitCode, 7);
    const insp = await inspectRexBlock(client, testSessionId, l1.blockId);
    assert.equal(insp.kind, "present");
    if (insp.kind === "present") {
      assert.equal(insp.ended, true);
      assert.equal(insp.alive, false);
      assert.equal(insp.exitCode, 7);
    }

    const screen = await surface.readScreen(testSessionId, l1.blockId, 40);
    assert.ok(screen.includes("HELLO_REX_LIVE"));

    // Send Escape to l2 (verifies rex send-key escape is accepted by live Rex)
    await surface.sendEscape(testSessionId, l2.blockId);

    // Close blocks explicitly
    await surface.closeBlock(testSessionId, l1.blockId);
    await surface.closeBlock(testSessionId, l2.blockId);
    await surface.closeBlock(testSessionId, l3.blockId);

    const afterClose = await inspectRexBlock(client, testSessionId, l1.blockId);
    assert.equal(afterClose.kind, "missing");
  });
});
