import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { codeTermsBefore, collectBaseline, findFirstChildCommand } from "../phase0/baseline.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const MAX_COMMAND_LINE = 40;
const MAX_INTRO_TERMS = 10;

describe("phase 0 baseline", () => {
  it("keeps the first child command inside the intro limits", () => {
    for (const name of ["README.md", "README.zh.md"]) {
      const text = readFileSync(join(repoRoot, name), "utf8");
      const found = findFirstChildCommand(text, name);
      const terms = codeTermsBefore(text, found.line);
      assert.ok(found.line <= MAX_COMMAND_LINE, `${name} first command is line ${found.line}: ${found.text}`);
      assert.ok(
        terms.length <= MAX_INTRO_TERMS,
        `${name} has ${terms.length} code terms before the command: ${terms.join(", ")}`,
      );
    }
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
