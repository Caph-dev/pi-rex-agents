import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { renderConfigReference } from "../../src/core/config.ts";
import { collectBaseline } from "../phase0/baseline.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const MARKER = "<!-- config-reference -->";

function readRepoFile(name: string): string {
  return readFileSync(join(repoRoot, name), "utf8");
}

function markedBlock(text: string, fileName: string): string {
  const parts = text.split(MARKER);
  assert.equal(parts.length, 3, `${fileName} needs two config-reference markers`);
  const body = parts[1] ?? "";
  assert.equal(body.startsWith("\n"), true, `${fileName} marker block should start on the next line`);
  assert.equal(body.endsWith("\n"), true, `${fileName} marker block should end before the closing marker`);
  return body.slice(1, -1);
}

function firstKeys(block: string): string[] {
  const keys: string[] = [];
  for (const line of block.split("\n")) {
    if (!line.trim()) continue;
    const match = /`([^`]+)`/.exec(line);
    if (!match?.[1]) throw new Error(`config reference line is missing a key: ${line}`);
    keys.push(match[1]);
  }
  return keys;
}

function behaviorTitles(text: string): string[] {
  return [...text.matchAll(/<!-- behavior: (.*?) -->/g)].map((match) => match[1] ?? "");
}

function testTitles(root: string): Set<string> {
  const titles = new Set<string>();
  const dir = join(root, "test");
  for (const entry of readdirSync(dir, { recursive: true })) {
    const name = String(entry);
    if (!name.endsWith(".ts")) continue;
    const source = readFileSync(join(dir, name), "utf8");
    const call = /\b(?:it|test)\(\s*(["'])/g;
    let match: RegExpExecArray | null;
    while ((match = call.exec(source))) {
      const quote = match[1] ?? "\"";
      let index = call.lastIndex;
      let value = "";
      while (index < source.length) {
        const ch = source[index] ?? "";
        if (ch === "\\") {
          value += source[index + 1] ?? "";
          index += 2;
          continue;
        }
        if (ch === quote) break;
        value += ch;
        index += 1;
      }
      titles.add(value);
      call.lastIndex = index + 1;
    }
  }
  return titles;
}

describe("readme contract", () => {
  it("renders the English config reference from the defaults", () => {
    const block = markedBlock(readRepoFile("README.md"), "README.md");
    assert.equal(block, renderConfigReference());
    const record = collectBaseline(repoRoot, { evidence: "not rerun" });
    assert.deepEqual(record.configKeys, firstKeys(block));
  });

  it("lists the same config keys in the Chinese reference", () => {
    const english = firstKeys(renderConfigReference());
    const chinese = firstKeys(markedBlock(readRepoFile("README.zh.md"), "README.zh.md"));
    assert.deepEqual(chinese, english);
  });

  it("points behavior comments at test titles", () => {
    const titles = testTitles(repoRoot);
    const english = behaviorTitles(readRepoFile("README.md"));
    const chinese = behaviorTitles(readRepoFile("README.zh.md"));
    assert.ok(english.length > 0);
    assert.deepEqual(chinese, english);
    const missing = english.filter((title) => !titles.has(title));
    assert.deepEqual(missing, []);
  });
});
