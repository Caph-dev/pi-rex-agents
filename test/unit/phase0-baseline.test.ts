import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { collectBaseline } from "../phase0/baseline.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

describe("phase 0 baseline", () => {
  it("matches the committed observation", () => {
    const fresh = collectBaseline(repoRoot, { evidence: "not rerun" });
    const committed: unknown = JSON.parse(
      readFileSync(new URL("../phase0/baseline.observed.json", import.meta.url), "utf8"),
    );
    assert.deepEqual(fresh, committed);
  });

  it("throws when the configuration keys heading is absent", () => {
    const root = mkdtempSync(join(tmpdir(), "rex-phase0-readme-"));
    try {
      writeFileSync(join(root, "README.md"), "/rex-agent scout find the loader\n");
      assert.throws(() => collectBaseline(root, { evidence: "not rerun" }), /## Configuration keys/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
