import {
  ClaudeHarnessDriver,
  CodexHarnessDriver,
  GenericHarnessDriver,
  GrokHarnessDriver,
  OpencodeHarnessDriver,
} from "./external.ts";
import { PiHarnessDriver } from "./pi.ts";
import type { HarnessDriver } from "./types.ts";

const piDriver = new PiHarnessDriver();
const claudeDriver = new ClaudeHarnessDriver();
const codexDriver = new CodexHarnessDriver();
const opencodeDriver = new OpencodeHarnessDriver();
const grokDriver = new GrokHarnessDriver();

export function getHarnessDriver(cli?: string, commandTemplate?: string): HarnessDriver {
  const key = (cli ?? "pi").trim().toLowerCase();
  switch (key) {
    case "":
    case "pi":
      return piDriver;
    case "claude":
      return claudeDriver;
    case "codex":
      return codexDriver;
    case "opencode":
      return opencodeDriver;
    case "grok":
      return grokDriver;
    default:
      return new GenericHarnessDriver(key, commandTemplate);
  }
}
