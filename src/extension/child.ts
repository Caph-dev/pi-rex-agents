import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { runAcceptCommand } from "../core/accept.ts";
import {
  writeActivitySnapshotAtomic,
  writeExitSidecarAtomic,
  type ExitSidecarPayload,
} from "../core/completion.ts";
import { oneLine } from "../core/host-text.ts";
import type { ActivitySnapshot } from "../core/lifecycle.ts";
import { INTERACTIVE_FINISH_LINE, isAgentMode, modeBehavior } from "../core/mode.ts";
import { hasActiveChildren } from "../core/runner.ts";
import { findLastAssistantMessage } from "../core/session.ts";

export interface SubagentErrorInfo {
  errorMessage: string;
  stopReason: "error";
}

export function findLatestAssistantError(
  messages: ReadonlyArray<{ role?: string; stopReason?: string; errorMessage?: unknown }> | undefined,
): SubagentErrorInfo | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (msg.stopReason !== "error") return null;
    const raw = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
    return {
      errorMessage: raw || "Subagent agent loop ended with stopReason=error.",
      stopReason: "error",
    };
  }
  return null;
}

export function buildCompletionSidecar(
  messages: ReadonlyArray<{ role?: string; stopReason?: string; errorMessage?: unknown }> | undefined,
  options?: { keepOpen?: boolean; summary?: string },
): ExitSidecarPayload {
  const err = findLatestAssistantError(messages);
  if (err) {
    return {
      type: "error",
      errorMessage: err.errorMessage,
      ...(typeof options?.keepOpen === "boolean" ? { keepOpen: options.keepOpen } : {}),
    };
  }
  return {
    type: "done",
    ...(options?.summary ? { summary: options.summary } : {}),
    ...(typeof options?.keepOpen === "boolean" ? { keepOpen: options.keepOpen } : {}),
  };
}

export function parseDeniedToolsEnv(rawValue: string | undefined): string[] {
  return (rawValue ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

const DoneParams = Type.Object({
  summary: Type.Optional(
    Type.String({ description: "Concise final summary of findings, changes, and verification." }),
  ),
  close: Type.Optional(
    Type.Boolean({
      description: "Whether to close this Rex block on completion (defaults to configured behavior.closeOnDone). Pass false to keep pane open for follow-up.",
    }),
  ),
});

const PingParams = Type.Object({
  message: Type.String({ description: "Help question or blocker to send back to the parent session." }),
});

export default function (pi: ExtensionAPI) {
  const subagentId = process.env.PI_REX_AGENT_ID?.trim() || "";
  const subagentName = process.env.PI_REX_AGENT_NAME?.trim() || "rex-agent";
  const subagentAgent = process.env.PI_REX_AGENT_AGENT?.trim() || "";
  const sessionFile = process.env.PI_REX_AGENT_SESSION?.trim() || "";
  const activityFile = process.env.PI_REX_AGENT_ACTIVITY_FILE?.trim() || "";
  const defaultCloseOnDone = process.env.PI_REX_AGENT_CLOSE_ON_DONE !== "0";
  const acceptCmd = process.env.PI_REX_AGENT_ACCEPT_CMD?.trim() || "";
  const rawMode = process.env.PI_REX_AGENT_MODE?.trim();
  const childMode = isAgentMode(rawMode) ? rawMode : "task";
  const { autoExit } = modeBehavior(childMode);

  const deniedList = parseDeniedToolsEnv(process.env.PI_DENY_TOOLS);
  const deniedSet = new Set(deniedList);

  let expanded = false;
  let availableTools: string[] = [];
  let explicitlyCompleted = false;
  let acceptRetries = 0;
  let lastMessages: Array<{ role?: string; stopReason?: string; errorMessage?: unknown }> = [];
  let turnCount = 0;
  let lastActivityWrite = 0;

  function emitActivity(state: ActivitySnapshot["state"], toolName?: string, force = false): void {
    if (!activityFile) return;
    const now = Date.now();
    if (!force && now - lastActivityWrite < 250) return;
    lastActivityWrite = now;
    try {
      writeActivitySnapshotAtomic(activityFile, {
        ts: now,
        ...(subagentId ? { runningChildId: subagentId } : {}),
        state,
        ...(toolName ? { toolName } : {}),
        turnCount,
      });
    } catch {
      // non-fatal activity write
    }
  }

  function renderToolsWidget(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    ctx.ui.setWidget("rex-agent-tools", (_tui, theme) => {
      const box = new Box(1, 0, (text) => theme.bg("toolSuccessBg", text));
      const tag = theme.bold(theme.fg("accent", `[${subagentAgent || subagentName}]`));
      const finish = childMode === "interactive" ? `\n${INTERACTIVE_FINISH_LINE}` : "";
      if (expanded) {
        const header = `${tag}${theme.fg("dim", ` — ${availableTools.length} available`)}${theme.fg("muted", "  (Ctrl+J to collapse)")}`;
        const list = availableTools.map((t) => theme.fg("dim", t)).join(theme.fg("muted", ", "));
        const deniedLine =
          deniedList.length > 0
            ? `\n${theme.fg("muted", "denied: ")}${deniedList.map((t) => theme.fg("error", t)).join(theme.fg("muted", ", "))}`
            : "";
        box.addChild(new Text(`${header}\n${list}${deniedLine}${finish}`, 0, 0));
      } else {
        const deniedPart =
          deniedList.length > 0
            ? theme.fg("dim", " · ") + theme.fg("error", `${deniedList.length} denied`)
            : "";
        box.addChild(
          new Text(
            `${tag}${theme.fg("dim", ` — ${availableTools.length} tools`)}${deniedPart}${theme.fg("muted", "  (Ctrl+J)")}${finish}`,
            0,
            0,
          ),
        );
      }
      return box;
    });
  }

  pi.registerShortcut("ctrl+j", {
    description: "Toggle Rex child tools widget",
    handler: (ctx) => {
      expanded = !expanded;
      renderToolsWidget(ctx);
    },
  });

  // Enforce PI_DENY_TOOLS on every tool call
  pi.on("tool_call", (event) => {
    if (deniedSet.has(event.toolName)) {
      return {
        block: true,
        reason: `Tool "${event.toolName}" is denied by this subagent's tool policy.`,
      };
    }
    return undefined;
  });

  pi.on("session_start", (_event, ctx) => {
    if (deniedSet.size > 0) {
      const current = pi.getActiveTools();
      const filtered = current.filter((name) => !deniedSet.has(name));
      if (filtered.length !== current.length) {
        pi.setActiveTools(filtered);
      }
    }
    availableTools = pi.getActiveTools();
    renderToolsWidget(ctx);
    emitActivity("starting", undefined, true);
  });

  pi.on("agent_start", () => {
    turnCount += 1;
    emitActivity("active", undefined, true);
  });

  pi.on("tool_execution_start", (event) => {
    emitActivity("active", oneLine(event.toolName), true);
  });

  pi.on("tool_execution_end", () => {
    emitActivity("active", undefined, false);
  });

  pi.on("agent_end", (event) => {
    lastMessages = (event.messages ?? []) as Array<{
      role?: string;
      stopReason?: string;
      errorMessage?: unknown;
    }>;
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (event.aborted) {
      emitActivity("interrupted", undefined, true);
      return;
    }

    if (explicitlyCompleted) return;

    if (hasActiveChildren()) {
      emitActivity("waiting-child", "grandchildren", true);
      return;
    }

    if (!autoExit) {
      emitActivity("waiting-user", undefined, true);
      return;
    }

    const err = findLatestAssistantError(lastMessages);

    // Run pre-completion accept check inside child before exiting (up to 2 retries)
    if (acceptCmd && !err && acceptRetries < 2) {
      const check = await runAcceptCommand(acceptCmd, ctx.cwd, { timeoutMs: 120_000 });
      if (check.exitCode !== 0 || check.timedOut || check.error) {
        acceptRetries += 1;
        emitActivity("active", "accept-retry", true);
        pi.sendUserMessage(
          [
            `The required accept check (\`${acceptCmd}\`) failed (attempt ${acceptRetries}/2, exit=${check.exitCode ?? "null"}).`,
            "Fix the issues and verify again before finishing:",
            check.output || check.error || "(no output)",
          ].join("\n\n"),
        );
        return;
      }
    }

    explicitlyCompleted = true;
    emitActivity(err ? "error" : "done", undefined, true);
    const keepOpen = !defaultCloseOnDone;
    if (sessionFile) {
      const summary = err ? undefined : findLastAssistantMessage(sessionFile) ?? undefined;
      writeExitSidecarAtomic(sessionFile, buildCompletionSidecar(lastMessages, { keepOpen, summary }));
    }
    if (!keepOpen) {
      ctx.shutdown();
    }
  });

  async function finishRexAgent(options: {
    summary?: string;
    close?: boolean;
    cwd: string;
    shutdown: () => void;
  }): Promise<{ text: string; isError: boolean }> {
    if (!subagentId && !sessionFile) {
      return {
        text: "Error: rex_agent_done is only available inside a Rex subagent session.",
        isError: true,
      };
    }

    if (acceptCmd) {
      const check = await runAcceptCommand(acceptCmd, options.cwd, { timeoutMs: 120_000 });
      if (check.exitCode !== 0 || check.timedOut || check.error) {
        return {
          text: `Cannot complete yet: accept check \`${acceptCmd}\` failed (exit=${check.exitCode ?? "null"}).\n${check.output || check.error || ""}`,
          isError: true,
        };
      }
    }

    const summary = options.summary?.trim() || (sessionFile ? findLastAssistantMessage(sessionFile) : null) || "";
    const close = options.close ?? defaultCloseOnDone;
    const keepOpen = !close;
    explicitlyCompleted = true;
    emitActivity("done", undefined, true);
    if (sessionFile) {
      writeExitSidecarAtomic(sessionFile, {
        type: "done",
        keepOpen,
        ...(summary ? { summary } : {}),
      });
    }
    if (!keepOpen) {
      setTimeout(() => options.shutdown(), 50).unref?.();
    }
    return {
      text: keepOpen
        ? "Completed and notified parent (pane kept open for follow-up)."
        : "Completed and notified parent; shutting down subagent session.",
      isError: false,
    };
  }

  // Child tool 1: rex_agent_done
  pi.registerTool({
    name: "rex_agent_done",
    label: "Rex Agent Done",
    description:
      "Mark this Rex subagent task complete and return your result to the parent session.",
    parameters: DoneParams,
    async execute(_id, params: Static<typeof DoneParams>, _signal, _onUpdate, ctx) {
      const result = await finishRexAgent({
        summary: params.summary,
        close: params.close,
        cwd: ctx.cwd,
        shutdown: () => ctx.shutdown(),
      });
      return {
        content: [{ type: "text", text: result.text }],
        details: undefined,
        ...(result.isError ? { isError: true } : {}),
      };
    },
  });

  pi.registerCommand("rex-done", {
    description: "Finish this Rex child and return the result to the parent",
    handler: async (args, ctx) => {
      const result = await finishRexAgent({
        summary: args.trim() || undefined,
        cwd: ctx.cwd,
        shutdown: () => ctx.shutdown(),
      });
      ctx.ui.notify(result.text, result.isError ? "error" : "info");
    },
  });

  // Child tool 2: rex_agent_ping
  pi.registerTool({
    name: "rex_agent_ping",
    label: "Rex Agent Ping",
    description:
      "Ask the parent session for clarification or help, then exit so the parent can resume you with rex_agent_resume.",
    parameters: PingParams,
    async execute(_id, params: Static<typeof PingParams>, _signal, _onUpdate, ctx) {
      if (!subagentId && !sessionFile) {
        return {
          content: [{ type: "text", text: "Error: rex_agent_ping is only available inside a Rex subagent session." }],
          details: undefined,
          isError: true,
        };
      }
      const message = params.message.trim();
      explicitlyCompleted = true;

      emitActivity("done", "ping", true);
      if (sessionFile) {
        writeExitSidecarAtomic(sessionFile, {
          type: "ping",
          message,
          keepOpen: false,
        });
      }
      setTimeout(() => ctx.shutdown(), 50).unref?.();
      return {
        content: [{ type: "text", text: "Help request sent to parent; exiting so parent can resume with guidance." }],
        details: undefined,
      };
    },
  });
}
