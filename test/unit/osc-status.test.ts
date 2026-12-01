import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  RexOscStatusTracker,
  attachRexOscStatusBridges,
  formatOsc7501,
  isValidOscId,
  normalizeOscSegment,
  sanitizeOscText,
} from "../../src/rex/osc-status.ts";

describe("OSC 7501 formatting & scoped child status", () => {
  it("formats valid child status reports with base64 msg/title and strips control chars", () => {
    const seq = formatOsc7501({
      state: "blocked",
      kind: "question",
      id: "rex-agents/abc123",
      app: "pi-rex-agents",
      title: "Scout\nAuth\x1b[31m",
      msg: "Need\tuser\u0007input\r\nnow",
      progress: 42.6,
    });

    assert.ok(seq.startsWith("\x1b]7501;"));
    assert.ok(seq.endsWith("\x1b\\"));
    assert.ok(Buffer.byteLength(seq, "utf8") < 4096);
    assert.ok(seq.includes("state=blocked"));
    assert.ok(seq.includes("id=rex-agents/abc123"));
    assert.ok(seq.includes("kind=question"));
    assert.ok(seq.includes("progress=43"));
    assert.ok(seq.includes("app=pi-rex-agents"));

    const titleB64 = seq.match(/title=([A-Za-z0-9+/=]+)/)?.[1];
    assert.ok(titleB64);
    assert.equal(Buffer.from(titleB64, "base64").toString("utf8"), "Scout Auth [31m");

    const msgB64 = seq.match(/msg=([A-Za-z0-9+/=]+)/)?.[1];
    assert.ok(msgB64);
    assert.equal(Buffer.from(msgB64, "base64").toString("utf8"), "Need user input now");
  });

  it("drops kind and progress when state is not blocked/working", () => {
    const seq = formatOsc7501({
      state: "done",
      kind: "permission",
      progress: 100,
      id: "rex-agents/r1",
    });
    assert.ok(!seq.includes("kind="));
    assert.ok(!seq.includes("progress="));
    assert.ok(seq.includes("state=done"));
  });

  it("rejects invalid OSC record ids and normalizes segments cleanly", () => {
    assert.equal(isValidOscId("rex-agents/child_1.a"), true);
    assert.equal(isValidOscId("bad id/with spaces"), false);
    assert.equal(normalizeOscSegment("Scout: Auth / DB!"), "Scout-Auth-DB");
    assert.throws(() => formatOsc7501({ state: "working", id: "bad id" }));
    assert.ok(Buffer.byteLength(sanitizeOscText("a".repeat(300), 192), "utf8") <= 192);
  });

  it("never writes root records and deduplicates/clears child records cleanly", () => {
    const sent: string[] = [];
    const tracker = new RexOscStatusTracker({
      enabled: true,
      isRexEnv: () => true,
      writer: (seq) => sent.push(seq),
    });

    tracker.setTuiActive(true);
    tracker.reportChild("run-1", { state: "working", title: "Scout", msg: "Reading" });
    tracker.reportChild("run-1", { state: "working", title: "Scout", msg: "Reading" }); // deduped
    tracker.reportChild("run-1", { state: "blocked", kind: "question", title: "Scout", msg: "Pick one" });
    tracker.clearChild("run-1");
    tracker.clearChild("run-1"); // already cleared

    assert.equal(sent.length, 3);
    assert.ok(sent[0].includes("id=rex-agents/run-1"));
    assert.ok(sent[1].includes("state=blocked:id=rex-agents/run-1"));
    assert.equal(sent[2], "\x1b]7501;state=clear:id=rex-agents/run-1\x1b\\");
  });

  it("bridges rex:blocked and herdr:blocked events to scoped ext-blocked child record", () => {
    const sent: string[] = [];
    const tracker = new RexOscStatusTracker({
      enabled: true,
      isRexEnv: () => true,
      writer: (seq) => sent.push(seq),
    });

    const hooks = new Map<string, Function>();
    const bus = new Map<string, Function>();
    const mockPi = {
      on: (name: string, fn: Function) => hooks.set(name, fn),
      events: {
        on: (name: string, fn: Function) => bus.set(name, fn),
      },
    } as unknown as ExtensionAPI;

    attachRexOscStatusBridges(mockPi, tracker);
    hooks.get("session_start")?.({}, { mode: "tui" } as unknown as ExtensionContext);

    bus.get("rex:blocked")?.({ active: true, id: "q1", label: "Choose database" });
    bus.get("rex:blocked")?.({ active: false, id: "q1" });
    hooks.get("session_shutdown")?.({ reason: "exit" }, {});

    assert.equal(sent.length, 2);
    assert.ok(sent[0].includes("state=blocked:id=rex-agents/ext-blocked"));
    assert.equal(sent[1], "\x1b]7501;state=clear:id=rex-agents/ext-blocked\x1b\\");
  });
});
