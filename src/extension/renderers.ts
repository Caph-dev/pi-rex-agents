import type { AgentToolResult, ExtensionAPI, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { formatAcceptLine } from "../core/accept.ts";
import { oneLine } from "../core/host-text.ts";
import {
  REX_RESULT_MESSAGE_TYPE,
  REX_STATUS_MESSAGE_TYPE,
  type SubagentResultDetails,
} from "../core/runner.ts";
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

      const bgRole =
        details.outcome === "failed"
          ? "toolErrorBg"
          : details.outcome === "cancelled"
            ? "customMessageBg"
            : details.outcome === "help-request"
              ? "customMessageBg"
              : "toolSuccessBg";

      const badgeColor =
        details.outcome === "failed"
          ? "error"
          : details.outcome === "help-request" || details.outcome === "cancelled"
            ? "warning"
            : "success";

      const badge =
        details.outcome === "completed"
          ? "✓"
          : details.outcome === "help-request"
            ? "?"
            : details.outcome === "cancelled"
              ? "⊘"
              : "✗";

      const dur = formatShortDuration(details.durationMs);
      const header =
        theme.fg(badgeColor, `${badge} `) +
        theme.bold(theme.fg("accent", oneLine(details.name))) +
        (details.agent ? theme.fg("dim", ` (${details.agent})`) : "") +
        theme.fg("muted", ` · ${details.model} [${details.thinking}] · ${dur}`);

      const lines: string[] = [header];

      if (details.acceptResult && details.acceptResult.verdict !== "none") {
        lines.push(theme.fg("dim", formatAcceptLine(details.acceptResult)));
      }
      if (details.worktree) {
        lines.push(
          theme.fg(
            "dim",
            `worktree: ${details.worktree.branch} (${details.worktree.cleanState}, +${details.worktree.commitsAhead ?? 0} commits) → ${details.worktree.path}`,
          ),
        );
      }

      const body =
        details.outcome === "help-request"
          ? details.pingMessage ?? "(help requested)"
          : details.outcome === "failed"
            ? details.errorMessage ?? details.summary
            : details.summary;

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

      const box = new Box(1, 0, (s) => theme.bg(bgRole, s));
      box.addChild(new Text(lines.join("\n"), 0, 0));
      return box;
    },
  );

  pi.registerMessageRenderer(REX_STATUS_MESSAGE_TYPE, (message, _options, theme: Theme) => {
    const box = new Box(1, 0, (s) => theme.bg("customMessageBg", s));
    const text = typeof message.content === "string" ? message.content : JSON.stringify(message.details ?? {});
    box.addChild(new Text(theme.fg("warning", text), 0, 0));
    return box;
  });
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
  args: { name?: string; agent?: string; model?: string; worktree?: { branch?: string } | null; persistent?: boolean },
  theme: Theme,
): Text {
  const label = oneLine(args.name ?? "rex-agent");
  const extras: string[] = [];
  if (args.agent) extras.push(`agent=${args.agent}`);
  if (args.model) extras.push(`model=${args.model}`);
  if (args.worktree?.branch) extras.push(`wt=${args.worktree.branch}`);
  if (args.persistent) extras.push("persistent");
  const meta = extras.length > 0 ? theme.fg("dim", ` (${extras.join(", ")})`) : "";
  return new Text(theme.bold(theme.fg("accent", "rex_agent ")) + theme.fg("text", label) + meta, 0, 0);
}
