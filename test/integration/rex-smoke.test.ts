import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { observeLaunch } from "../phase0/observe-launch.ts";

describe("phase 0 launch smoke", () => {
  it("keeps the two launches sequential", async (t) => {
    await t.test("stale PI_REX_AGENT_* are gone and this launch's exports remain", async () => {
      const observed = await observeLaunch("env");
      assert.equal(observed.kind, "env");
      assert.equal(observed.completion.delivered, true);
      assert.equal(observed.completion.token, "env-held");
      assert.equal(observed.completion.sidecarDeleted, true);
      assert.equal(observed.env.seen.PI_REX_AGENT_STALE, undefined);
      assert.equal(observed.env.seen.PI_REX_AGENT_ID, observed.completion.runId);
      assert.equal(observed.env.seen.PI_REX_AGENT_NAME, "phase0-env");
      assert.equal(observed.env.seen.PI_REX_AGENT_CLOSE_ON_DONE, "0");
      assert.equal(observed.env.seen.PI_REX_AGENT_DEPTH, "1");
      assert.equal(observed.env.seen.PI_REX_AGENT_SESSION, observed.completion.sessionFile);
      assert.ok(observed.env.seen.PI_REX_AGENT_ACTIVITY_FILE);
    });

    await t.test("literal pi is the stub that was only on the parent PATH", async () => {
      const observed = await observeLaunch("path");
      assert.equal(observed.kind, "path");
      assert.equal(observed.path.stubRan, true);
      assert.equal(observed.completion.delivered, true);
      assert.equal(observed.completion.outcome, "completed");
      assert.equal(observed.completion.sidecarDeleted, true);
      assert.ok(observed.completion.token === "stub-ran" || observed.completion.token === "env-held");
    });
  });
});
