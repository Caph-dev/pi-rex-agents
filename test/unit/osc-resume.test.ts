import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { getRexAgentsConfigDir } from "../../src/core/config.ts";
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
    const lua = formatRexResumeTrustLua();
    assert.equal(
      lua,
      [
        'rex.set("resume.trust.pi_rex_worktree", {',
        '  command = { "pi", "--session", rex.match.uuid },',
        `  dir = ${JSON.stringify(realWorktreesDir())},`,
        "})",
      ].join("\n"),
    );
  });
});

function realWorktreesDir(path = resolve(join(getRexAgentsConfigDir(), "worktrees"))): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(realWorktreesDir(parent), basename(path));
  }
}
