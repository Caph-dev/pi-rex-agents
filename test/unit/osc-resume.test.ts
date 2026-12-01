import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getRexAgentsConfigDir } from "../../src/core/config.ts";
import { DEFAULT_CHILD_ENTRY_PATH } from "../../src/extension/index.ts";
import {
  formatOsc7577Clear,
  formatOsc7577Report,
  formatRexResumeTrustLua,
  shouldUnsetOsc7577ForChild,
} from "../../src/rex/osc-resume.ts";

describe("OSC 7577 formatting, child policy & Lua trust helper", () => {
  const token = "dummy-token-replace-me";

  it("matches Rex Program Resume Protocol spec test vectors exactly", () => {
    // Vector 1: nvim -S /home/user/.local/state/nvim/sessions/8f2c1d.vim
    const nvim = formatOsc7577Report(
      { argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"] },
      { pid: 74877, time: 1795543200, token },
    );
    assert.equal(
      nvim,
      "\x1b]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\x1b\\",
    );

    // Vector 2: clear=1
    const clear = formatOsc7577Clear({ pid: 74877, time: 1795543200, token });
    assert.equal(
      clear,
      "\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\",
    );

    // Vector 3: lazygit with cwd
    const lazygit = formatOsc7577Report(
      { argv: ["lazygit"], cwd: "/home/user/src/project" },
      { pid: 74877, time: 1795543200, token },
    );
    assert.equal(
      lazygit,
      "\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\",
    );
  });

  it("rejects relative program paths, relative cwd, and control chars", () => {
    assert.equal(
      formatOsc7577Report({ argv: ["./run.sh"] }, { pid: 100, time: 1795543200, token }),
      undefined,
    );
    assert.equal(
      formatOsc7577Report({ argv: ["pi"], cwd: "project" }, { pid: 100, time: 1795543200, token }),
      undefined,
    );
    assert.equal(
      formatOsc7577Report({ argv: ["pi", "bad\narg"] }, { pid: 100, time: 1795543200, token }),
      undefined,
    );
  });

  it("unsets OSC7577_TOKEN for disposable children and preserves for worktrees when configured", () => {
    assert.equal(shouldUnsetOsc7577ForChild({ worktree: false, persistent: false, resumeWorktrees: true }), true);
    assert.equal(shouldUnsetOsc7577ForChild({ worktree: false, persistent: true, resumeWorktrees: true }), true);
    assert.equal(shouldUnsetOsc7577ForChild({ worktree: true, persistent: false, resumeWorktrees: true }), false);
    assert.equal(shouldUnsetOsc7577ForChild({ worktree: true, persistent: false, resumeWorktrees: false }), true);
  });

  it("trusts the worktree pi resume command", () => {
    const childEntry = fileURLToPath(new URL("../../src/extension/child.ts", import.meta.url));
    assert.equal(childEntry, DEFAULT_CHILD_ENTRY_PATH);
    const worktrees = join(getRexAgentsConfigDir(), "worktrees");
    const lua = formatRexResumeTrustLua();
    assert.equal(lua.includes("rex.match.any"), false);
    assert.equal(lua.includes('trust_pi("plain"'), false);
    assert.equal(lua.includes("--session-dir"), false);
    assert.ok(lua.includes("rex.match.uuid"));
    assert.ok(lua.includes(JSON.stringify(childEntry)));
    assert.ok(lua.includes(JSON.stringify(worktrees)));
    assert.ok(lua.includes('["--tools"] = { "keep", values = 1 }'));
    assert.ok(lua.includes('["--append-system-prompt"] = { "keep", values = 1 }'));
    assert.ok(lua.includes('["--system-prompt"] = { "keep", values = 1 }'));
    assert.match(lua, /command = \{ "pi", "--session", rex\.match\.uuid, "-e", /);
  });
});
