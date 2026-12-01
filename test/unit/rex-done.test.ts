import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import childExtension from "../../src/extension/child.ts";

const ENV_KEYS = [
  "PI_REX_AGENT_ID",
  "PI_REX_AGENT_SESSION",
  "PI_REX_AGENT_AUTO_EXIT",
  "PI_REX_AGENT_PERSISTENT",
  "PI_REX_AGENT_ACCEPT_CMD",
  "PI_REX_AGENT_MODE",
  "PI_REX_AGENT_CLOSE_ON_DONE",
] as const;

describe("/rex-done", () => {
  const saved = new Map<string, string | undefined>();

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });

  function setEnv(values: Record<string, string | undefined>): void {
    for (const key of ENV_KEYS) {
      if (!saved.has(key)) saved.set(key, process.env[key]);
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  it("writes the same completion sidecar as rex_agent_done", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-"));
    try {
      const toolSession = join(dir, "tool.jsonl");
      const commandSession = join(dir, "command.jsonl");
      setEnv({
        PI_REX_AGENT_ID: "child-1",
        PI_REX_AGENT_SESSION: toolSession,
        PI_REX_AGENT_AUTO_EXIT: undefined,
        PI_REX_AGENT_PERSISTENT: undefined,
        PI_REX_AGENT_ACCEPT_CMD: undefined,
        PI_REX_AGENT_MODE: "interactive",
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });

      const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>();
      childExtension({
        registerShortcut() {},
        on() {},
        getActiveTools() {
          return [];
        },
        setActiveTools() {},
        sendUserMessage() {},
        registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }) {
          tools.set(def.name, def);
        },
        registerCommand() {},
      } as never);
      const tool = tools.get("rex_agent_done");
      assert.ok(tool);
      await tool.execute("call", { summary: "from-tool" }, undefined, undefined, {
        cwd: dir,
        shutdown() {},
      });

      setEnv({ PI_REX_AGENT_SESSION: commandSession });
      const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
      const notices: string[] = [];
      childExtension({
        registerShortcut() {},
        on() {},
        getActiveTools() {
          return [];
        },
        setActiveTools() {},
        sendUserMessage() {},
        registerTool() {},
        registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
          commands.set(name, def);
        },
      } as never);
      const command = commands.get("rex-done");
      assert.ok(command);
      await command.handler("from-command", {
        cwd: dir,
        shutdown() {},
        hasUI: true,
        ui: {
          notify(text: string) {
            notices.push(text);
          },
        },
      });

      const toolExit = JSON.parse(readFileSync(`${toolSession}.exit`, "utf8")) as {
        type: string;
        keepOpen: boolean;
        summary: string;
      };
      const commandExit = JSON.parse(readFileSync(`${commandSession}.exit`, "utf8")) as {
        type: string;
        keepOpen: boolean;
        summary: string;
      };
      assert.equal(toolExit.type, "done");
      assert.equal(commandExit.type, "done");
      assert.equal(toolExit.keepOpen, false);
      assert.equal(commandExit.keepOpen, false);
      assert.equal(toolExit.summary, "from-tool");
      assert.equal(commandExit.summary, "from-command");
      assert.equal(notices[0], "Completed and notified parent; shutting down subagent session.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses completion when the accept check fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-done-accept-"));
    try {
      const session = join(dir, "child.jsonl");
      setEnv({
        PI_REX_AGENT_ID: "child-2",
        PI_REX_AGENT_SESSION: session,
        PI_REX_AGENT_ACCEPT_CMD: "false",
        PI_REX_AGENT_MODE: "interactive",
        PI_REX_AGENT_AUTO_EXIT: undefined,
        PI_REX_AGENT_PERSISTENT: undefined,
        PI_REX_AGENT_CLOSE_ON_DONE: "1",
      });
      const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>();
      const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
      childExtension({
        registerShortcut() {},
        on() {},
        getActiveTools() {
          return [];
        },
        setActiveTools() {},
        sendUserMessage() {},
        registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }) {
          tools.set(def.name, def);
        },
        registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
          commands.set(name, def);
        },
      } as never);
      const tool = tools.get("rex_agent_done");
      assert.ok(tool);
      const toolResult = await tool.execute("call", { summary: "nope" }, undefined, undefined, {
        cwd: dir,
        shutdown() {},
      });
      assert.equal(toolResult.isError, true);
      assert.equal(toolResult.content[0]?.text.includes("Cannot complete yet"), true);

      const notices: Array<{ text: string; level: string }> = [];
      const command = commands.get("rex-done");
      assert.ok(command);
      await command.handler("nope", {
        cwd: dir,
        shutdown() {},
        hasUI: true,
        ui: {
          notify(text: string, level: string) {
            notices.push({ text, level });
          },
        },
      });
      assert.equal(notices[0]?.level, "error");
      assert.equal(notices[0]?.text.includes("Cannot complete yet"), true);
      assert.throws(() => readFileSync(`${session}.exit`, "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
