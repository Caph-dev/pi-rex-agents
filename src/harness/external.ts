import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "../core/host-text.ts";
import { resolveArtifactFileName } from "../core/session.ts";
import type {
  BuiltHarnessCommand,
  HarnessDriver,
  HarnessResult,
  SubagentLaunchContext,
  SubagentResultContext,
} from "./types.ts";

function buildExternalPrompt(context: SubagentLaunchContext): string {
  const parts = [context.roleBlock, context.modeHint, context.task, context.summaryInstruction].filter(
    (part) => Boolean(part && part.trim()),
  );
  return parts.join("\n\n");
}

function writePromptArtifact(context: SubagentLaunchContext): string {
  const contextDir = join(context.artifactDir, "context");
  mkdirSync(contextDir, { recursive: true, mode: 0o700 });
  const filePath = join(contextDir, resolveArtifactFileName(context.name, ".md"));
  writeFileSync(filePath, buildExternalPrompt(context), { mode: 0o600 });
  return filePath;
}

function finalizeScript(
  cwd: string,
  execLine: string,
  sentinelFile: string,
): string {
  return [
    `cd ${shellQuote(cwd)}`,
    execLine,
    "__rex_exit=$?",
    'echo "__REX_AGENT_DONE_${__rex_exit}__"',
    `printf '%s\\n' "$__rex_exit" > ${shellQuote(sentinelFile)}`,
  ].join("\n");
}

async function fallbackCaptureResult(context: SubagentResultContext): Promise<HarnessResult | null> {
  if (context.completionResult.summary) {
    return { summary: context.completionResult.summary };
  }
  try {
    const raw = await context.readScreen(120);
    const cleaned = raw.replace(/__REX_AGENT_DONE_\d+__/g, "").trim();
    if (cleaned) return { summary: cleaned };
  } catch {
    // ignore read error
  }
  return null;
}

export class ClaudeHarnessDriver implements HarnessDriver {
  readonly id = "claude";
  readonly name = "Claude Code";
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;

  formatModel(plan: { modelId: string }): string {
    return plan.modelId;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const sentinelFile = join(context.artifactDir, `sentinel-${context.id}.done`);
    const promptPath = writePromptArtifact(context);
    const parts = ["claude", "--model", shellQuote(this.formatModel(context.runtimePlan))];
    if (context.resumeSessionId) {
      parts.push("--resume", shellQuote(context.resumeSessionId));
    }
    if (context.effectiveAutoExit) {
      parts.push("-p", `"$(cat ${shellQuote(promptPath)})"`);
    } else {
      parts.push(`"$(cat ${shellQuote(promptPath)})"`);
    }
    return {
      cli: this.id,
      sentinelFile,
      scriptPreamble: "",
      command: finalizeScript(context.effectiveCwd, parts.join(" "), sentinelFile),
    };
  }

  extractResult = fallbackCaptureResult;
}

export class CodexHarnessDriver implements HarnessDriver {
  readonly id = "codex";
  readonly name = "Codex";
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;

  formatModel(plan: { modelId: string }): string {
    return plan.modelId;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const sentinelFile = join(context.artifactDir, `sentinel-${context.id}.done`);
    const promptPath = writePromptArtifact(context);
    const parts = ["codex"];
    if (context.effectiveAutoExit) {
      parts.push("exec");
    }
    parts.push("--model", shellQuote(this.formatModel(context.runtimePlan)));
    if (context.runtimePlan.thinking && context.runtimePlan.thinking !== "off") {
      parts.push("-c", shellQuote(`model_reasoning_effort="${context.runtimePlan.thinking}"`));
    }
    parts.push(`"$(cat ${shellQuote(promptPath)})"`);
    return {
      cli: this.id,
      sentinelFile,
      scriptPreamble: "",
      command: finalizeScript(context.effectiveCwd, parts.join(" "), sentinelFile),
    };
  }

  extractResult = fallbackCaptureResult;
}

export class OpencodeHarnessDriver implements HarnessDriver {
  readonly id = "opencode";
  readonly name = "OpenCode";
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;

  formatModel(plan: { model: string }): string {
    return plan.model;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const sentinelFile = join(context.artifactDir, `sentinel-${context.id}.done`);
    const promptPath = writePromptArtifact(context);
    const parts = [
      "opencode",
      "run",
      "--model",
      shellQuote(this.formatModel(context.runtimePlan)),
      `"$(cat ${shellQuote(promptPath)})"`,
    ];
    return {
      cli: this.id,
      sentinelFile,
      scriptPreamble: "",
      command: finalizeScript(context.effectiveCwd, parts.join(" "), sentinelFile),
    };
  }

  extractResult = fallbackCaptureResult;
}

export class GrokHarnessDriver implements HarnessDriver {
  readonly id = "grok";
  readonly name = "Grok";
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;

  formatModel(plan: { modelId: string }): string {
    return plan.modelId;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const sentinelFile = join(context.artifactDir, `sentinel-${context.id}.done`);
    const promptPath = writePromptArtifact(context);
    const parts = [
      "grok",
      "--model",
      shellQuote(this.formatModel(context.runtimePlan)),
      `"$(cat ${shellQuote(promptPath)})"`,
    ];
    return {
      cli: this.id,
      sentinelFile,
      scriptPreamble: "",
      command: finalizeScript(context.effectiveCwd, parts.join(" "), sentinelFile),
    };
  }

  extractResult = fallbackCaptureResult;
}

export class GenericHarnessDriver implements HarnessDriver {
  readonly id: string;
  readonly name: string;
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;
  private readonly commandTemplate: string;

  constructor(cliName: string, commandTemplate?: string) {
    this.id = cliName;
    this.name = cliName;
    this.commandTemplate = commandTemplate ?? `${cliName} --model {model} {task}`;
  }

  formatModel(plan: { modelId: string }): string {
    return plan.modelId;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const sentinelFile = join(context.artifactDir, `sentinel-${context.id}.done`);
    const promptPath = writePromptArtifact(context);
    const rendered = this.commandTemplate
      .replace(/\{model\}/g, shellQuote(this.formatModel(context.runtimePlan)))
      .replace(/\{cwd\}/g, shellQuote(context.effectiveCwd))
      .replace(/\{task\}/g, `"$(cat ${shellQuote(promptPath)})"`);

    return {
      cli: this.id,
      sentinelFile,
      scriptPreamble: "",
      command: finalizeScript(context.effectiveCwd, rendered, sentinelFile),
    };
  }

  extractResult = fallbackCaptureResult;
}
