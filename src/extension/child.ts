import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runAcceptCommand } from "../core/accept.ts";
import { writeActivitySnapshotAtomic, writeExitSidecarAtomic, type ExitSidecarPayload } from "../core/completion.ts";
import { oneLine } from "../core/host-text.ts";
import type { ActivitySnapshot } from "../core/lifecycle.ts";
import { INTERACTIVE_FINISH_LINE, isAgentMode, modeBehavior } from "../core/mode.ts";
import { hasActiveChildren } from "../core/runtime.ts";
import { findLastAssistantMessage } from "../core/session.ts";

type AssistantMessage = { role?: string; stopReason?: string; errorMessage?: unknown };

export function findLatestAssistantError(messages: readonly AssistantMessage[] = []) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    if (message.stopReason !== "error") break;
    const text = typeof message.errorMessage === "string" && message.errorMessage.trim();
    return { errorMessage: text || "Subagent agent loop ended with stopReason=error.", stopReason: "error" as const };
  }
  return null;
}

export function buildCompletionSidecar(
  messages?: readonly AssistantMessage[],
  options?: { keepOpen?: boolean; summary?: string },
): ExitSidecarPayload {
  const error = findLatestAssistantError(messages);
  return error
    ? { type: "error", errorMessage: error.errorMessage, keepOpen: options?.keepOpen }
    : { type: "done", summary: options?.summary || undefined, keepOpen: options?.keepOpen };
}

export function parseDeniedToolsEnv(rawValue?: string): string[] {
  return (rawValue ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

function toolResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) };
}

export default function (pi: ExtensionAPI) {
  const id = process.env.PI_REX_AGENT_ID?.trim();
  const label = process.env.PI_REX_AGENT_AGENT?.trim() || process.env.PI_REX_AGENT_NAME?.trim() || "rex-agent";
  const sessionFile = process.env.PI_REX_AGENT_SESSION?.trim();
  const activityFile = process.env.PI_REX_AGENT_ACTIVITY_FILE?.trim();
  const closeOnDone = process.env.PI_REX_AGENT_CLOSE_ON_DONE !== "0";
  const accept = process.env.PI_REX_AGENT_ACCEPT_CMD?.trim();
  const rawMode = process.env.PI_REX_AGENT_MODE?.trim();
  const mode = isAgentMode(rawMode) ? rawMode : "task";
  const { autoExit, interactive } = modeBehavior(mode);
  const denied = new Set(parseDeniedToolsEnv(process.env.PI_DENY_TOOLS));
  let expanded = false;
  let completed = false;
  let acceptRetries = 0;
  let lastMessages: readonly AssistantMessage[] = [];
  let turnCount = 0;
  let lastActivityWrite = 0;

  function emitActivity(state: ActivitySnapshot["state"], toolName?: string, force = false): void {
    if (!activityFile) return;
    const ts = Date.now();
    if (!force && ts - lastActivityWrite < 250) return;
    lastActivityWrite = ts;
    try {
      writeActivitySnapshotAtomic(activityFile, { ts, runningChildId: id, state, toolName, turnCount });
    } catch {
      // Activity is best-effort. Completion uses a separate file.
    }
  }

  function renderToolsWidget(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const active = pi.getActiveTools();
    ctx.ui.setWidget("rex-agent-tools", (_tui, theme) => {
      const heading = theme.bold(theme.fg("accent", `[${oneLine(label)}]`));
      const count = theme.fg("dim", ` — ${active.length} tools`);
      const shortcut = theme.fg("muted", expanded ? " (Ctrl+J to collapse)" : " (Ctrl+J)");
      const lines = [heading + count + shortcut];
      if (expanded) {
        lines.push(theme.fg("dim", active.join(", ")));
        if (denied.size) lines.push(theme.fg("error", `denied: ${[...denied].join(", ")}`));
      } else if (denied.size) {
        lines[0] += theme.fg("error", ` · ${denied.size} denied`);
      }
      if (interactive) lines.push(INTERACTIVE_FINISH_LINE);
      return new Text(lines.join("\n"), 1, 0);
    });
  }

  function report(payload: ExitSidecarPayload): void {
    emitActivity(payload.type === "error" ? "error" : "done", undefined, true);
    if (sessionFile) writeExitSidecarAtomic(sessionFile, payload);
    completed = true;
  }

  function sessionSummary(): string | undefined {
    return sessionFile ? findLastAssistantMessage(sessionFile) ?? undefined : undefined;
  }

  pi.registerShortcut("ctrl+j", {
    description: "Toggle Rex child tools widget",
    handler(ctx) {
      expanded = !expanded;
      renderToolsWidget(ctx);
    },
  });
  pi.on("tool_call", (event) => {
    if (denied.has(event.toolName)) {
      return { block: true, reason: `Tool "${event.toolName}" is denied by this subagent's tool policy.` };
    }
  });
  pi.on("session_start", (_event, ctx) => {
    const active = pi.getActiveTools();
    const allowed = active.filter((name) => !denied.has(name));
    if (allowed.length !== active.length) pi.setActiveTools(allowed);
    renderToolsWidget(ctx);
    emitActivity("starting", undefined, true);
  });
  pi.on("agent_start", () => {
    turnCount += 1;
    emitActivity("active", undefined, true);
  });
  pi.on("tool_execution_start", (event) => emitActivity("active", oneLine(event.toolName), true));
  pi.on("tool_execution_end", () => emitActivity("active"));
  pi.on("agent_end", (event) => { lastMessages = event.messages; });

  pi.on("agent_settled", async (event, ctx) => {
    if (event.aborted) return emitActivity("interrupted", undefined, true);
    if (completed) return;
    if (hasActiveChildren()) return emitActivity("waiting-child", undefined, true);
    if (!autoExit) return emitActivity("waiting-user", undefined, true);

    const payload = buildCompletionSidecar(lastMessages, { keepOpen: !closeOnDone });
    if (accept && payload.type !== "error" && acceptRetries < 2) {
      const check = await runAcceptCommand(accept, ctx.cwd);
      if (check.exitCode !== 0 || check.timedOut || check.error) {
        acceptRetries += 1;
        emitActivity("active", "accept-retry", true);
        pi.sendUserMessage([
          `The required accept check (\`${accept}\`) failed (attempt ${acceptRetries}/2, exit=${check.exitCode ?? "null"}).`,
          "Fix the issues and verify again before finishing:",
          check.output || check.error || "(no output)",
        ].join("\n\n"));
        return;
      }
    }

    if (payload.type === "done") payload.summary = sessionSummary();
    report(payload);
    if (closeOnDone) ctx.shutdown();
  });

  async function finish(ctx: ExtensionContext, { summary, close = closeOnDone }: { summary?: string; close?: boolean }) {
    if (!id && !sessionFile) {
      return { text: "Error: rex_agent_done is only available inside a Rex subagent session.", isError: true };
    }
    if (accept) {
      const check = await runAcceptCommand(accept, ctx.cwd);
      if (check.exitCode !== 0 || check.timedOut || check.error) {
        return {
          text: `Cannot complete yet: accept check \`${accept}\` failed (exit=${check.exitCode ?? "null"}).\n${check.output || check.error || ""}`,
          isError: true,
        };
      }
    }
    report({ type: "done", keepOpen: !close, summary: summary?.trim() || sessionSummary() });
    if (close) setTimeout(() => ctx.shutdown(), 50).unref?.();
    return {
      text: close ? "Completed and notified parent; shutting down subagent session." : "Completed and notified parent (pane kept open for follow-up).",
      isError: false,
    };
  }

  pi.registerTool({
    name: "rex_agent_done",
    label: "Rex Agent Done",
    description: "Mark this Rex subagent task complete and return your result to the parent session.",
    parameters: Type.Object({
      summary: Type.Optional(Type.String({ description: "Summary of findings, changes, and verification" })),
      close: Type.Optional(Type.Boolean({ description: "Close the pane on completion (defaults to behavior.closeOnDone)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const result = await finish(ctx, params);
      return toolResult(result.text, result.isError);
    },
  });
  pi.registerCommand("rex-done", {
    description: "Finish this Rex child and return the result to the parent",
    async handler(args, ctx) {
      const result = await finish(ctx, { summary: args });
      ctx.ui.notify(result.text, result.isError ? "error" : "info");
    },
  });
  pi.registerTool({
    name: "rex_agent_ping",
    label: "Rex Agent Ping",
    description: "Ask the parent for help and exit so it can continue with rex_agent({ resumeSession }).",
    parameters: Type.Object({ message: Type.String({ description: "Question or blocker to share with the parent" }) }),
    async execute(_id, { message }, _signal, _onUpdate, ctx) {
      if (!id && !sessionFile) return toolResult("Error: rex_agent_ping is only available inside a Rex subagent session.", true);
      report({ type: "ping", message: message.trim(), keepOpen: false });
      setTimeout(() => ctx.shutdown(), 50).unref?.();
      return toolResult("Help request sent to parent; exiting so parent can resume with guidance.");
    },
  });
}
