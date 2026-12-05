import type { AgentToolResult, ExtensionAPI, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { formatAcceptLine } from "../core/accept.ts";
import { oneLine } from "../core/host-text.ts";
import { REX_RESULT_MESSAGE_TYPE, type SubagentResultDetails } from "../core/runtime.ts";
import { formatShortDuration } from "./widget.ts";

export function registerRexMessageRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<SubagentResultDetails>(
    REX_RESULT_MESSAGE_TYPE,
    (message, options, theme: Theme) => {
      const details = message.details;
      if (!details) {
        const box = new Box(1, 1, (s) => theme.bg("customMessageBg", s));
        box.addChild(new Text(typeof message.content === "string" ? message.content : "[rex_agent_result]", 0, 0));
        return box;
      }

      const style = {
        completed: { badge: "✓", color: "success", background: "toolSuccessBg" },
        failed: { badge: "✗", color: "error", background: "toolErrorBg" },
        cancelled: { badge: "⊘", color: "warning", background: "customMessageBg" },
        "help-request": { badge: "?", color: "warning", background: "customMessageBg" },
      } as const;
      const { badge, color, background } = style[details.outcome];

      const dur = formatShortDuration(details.durationMs);
      const model = details.model ? `${details.model} [${details.thinking}]` : "session model";
      const header =
        theme.fg(color, `${badge} `) +
        theme.bold(theme.fg("accent", oneLine(details.name))) +
        (details.agent ? theme.fg("dim", ` (${details.agent})`) : "") +
        theme.fg("muted", ` · ${model} · ${dur}`);

      const lines: string[] = [header];

      if (details.acceptResult && details.acceptResult.verdict !== "none") {
        lines.push(theme.fg("dim", formatAcceptLine(details.acceptResult)));
      }
      const worktree = details.worktree;
      if (worktree) {
        const git = `${worktree.cleanState}, +${worktree.commitsAhead ?? "?"} commits`;
        lines.push(theme.fg("dim", `worktree: ${worktree.branch} (${git}) → ${worktree.path}`));
      }

      let body = details.summary;
      if (details.outcome === "help-request") body = details.pingMessage ?? "(help requested)";
      if (details.outcome === "failed") body = [details.errorMessage, details.summary].filter(Boolean).join("\n\n");

      if (options.expanded) {
        if (body) lines.push("", body);
        lines.push("", theme.fg("dim", `session: ${details.sessionFile}`));
        if (details.keepOpen) {
          lines.push(theme.fg("dim", `rex block kept open: ${details.blockId} (session ${details.sessionId})`));
        }
      } else {
        const preview = oneLine(body || "").slice(0, 140);
        if (preview) lines.push(theme.fg("text", preview + (body.length > 140 ? "…" : "")));
        lines.push(theme.fg("dim", `Ctrl+O to expand · id=${details.id}`));
      }

      const box = new Box(1, 0, (s) => theme.bg(background, s));
      box.addChild(new Text(lines.join("\n"), 0, 0));
      return box;
    },
  );
}

export function renderToolTextResult(
  result: AgentToolResult<unknown>,
  _options: ToolRenderResultOptions,
  theme: Theme,
): Text {
  const textPart = result.content.find((c) => c.type === "text");
  const raw = textPart && textPart.type === "text" ? textPart.text : "";
  return new Text(theme.fg("text", raw), 0, 0);
}

export function renderRexAgentCall(
  args: { name?: string; agent?: string; model?: string; worktree?: { branch?: string } | null; resumeSession?: string },
  theme: Theme,
): Text {
  const label = oneLine(args.name ?? (args.resumeSession ? "Resume" : "rex-agent"));
  const extras: string[] = [];
  if (args.agent) extras.push(`agent=${args.agent}`);
  if (args.model) extras.push(`model=${args.model}`);
  if (args.worktree?.branch) extras.push(`wt=${args.worktree.branch}`);
  const meta = extras.length > 0 ? theme.fg("dim", ` (${extras.join(", ")})`) : "";
  return new Text(theme.bold(theme.fg("accent", "rex_agent ")) + theme.fg("text", label) + meta, 0, 0);
}
