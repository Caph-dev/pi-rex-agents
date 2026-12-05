import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { RexAgentsConfig } from "../core/config.ts";
import { oneLine } from "../core/host-text.ts";
import { projectLifecycle, type LifecycleProjection } from "../core/lifecycle.ts";
import { INTERACTIVE_FINISH_LINE } from "../core/mode.ts";
import type { RunningSubagent, RuntimeState } from "../core/runtime.ts";

export const REX_WIDGET_ID = "rex-agents";

function formatElapsedDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (num: number) => String(num).padStart(2, "0");
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}h${pad(minutes % 60)}m`
    : `${pad(minutes)}:${pad(seconds % 60)}`;
}

export function formatShortDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h`;
}

export function buildWidgetHeaderLine(width: number, activeCount: number, openCount: number, theme: Theme): string {
  const color = activeCount === 0 ? "warning" : "accent";
  const title = " Rex Agents ";
  const summary = ` ${activeCount} active · ${openCount} open `;
  const fill = width - visibleWidth(`╭─${title}${summary}─╮`);
  if (fill < 1) return truncateToWidth(theme.fg(color, `╭─${title}${summary}╮`), width, "…");
  return theme.fg(color, `╭─${title}${"─".repeat(fill)}`) + theme.fg("muted", summary) + theme.fg(color, "─╮");
}

function formatRowStatus(proj: LifecycleProjection) {
  const duration = formatShortDuration(proj.stateDurationMs);
  switch (proj.status) {
    case "waiting": return { text: `${proj.detail ?? "waiting"} ${duration}`, color: proj.isActive ? "dim" : "warning" } as const;
    case "running": return { text: `running${proj.detail ? ` · ${oneLine(proj.detail)}` : ""} ${duration}`, color: "accent" } as const;
    case "stopping": return { text: "stopping…", color: "warning" } as const;
    default: return { text: `${proj.status} ${duration}`, color: proj.isActive ? "accent" : "dim" } as const;
  }
}

export function renderSubagentWidgetLines(
  subagents: readonly RunningSubagent[],
  width: number,
  theme: Theme,
  now = Date.now(),
): string[] {
  if (subagents.length === 0 || width < 10) return [];

  const rows = subagents.map((run) => ({ run, proj: projectLifecycle(run.lifecycle, now) }));
  const activeCount = rows.filter(({ proj }) => proj.isActive).length;
  const openCount = rows.length - activeCount;

  const borderColor = activeCount === 0 ? "warning" : "accent";
  const lines: string[] = [buildWidgetHeaderLine(width, activeCount, openCount, theme)];
  const innerWidth = width - 4;
  const wrap = (text: string) => {
    const inner = truncateToWidth(text, innerWidth, "…");
    const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(inner)));
    return theme.fg(borderColor, "│ ") + inner + padding + theme.fg(borderColor, " │");
  };

  for (const { run, proj } of rows) {
    const clock = formatElapsedDuration(proj.elapsedMs);
    const tag = run.agent ? ` (${oneLine(run.agent)})` : "";
    const status = formatRowStatus(proj);

    const statusPlain = truncateToWidth(status.text, Math.max(8, Math.floor(innerWidth * 0.45)), "…");
    const statusW = visibleWidth(statusPlain);
    const leftBudget = Math.max(1, innerWidth - statusW - 1);
    const leftPlain = truncateToWidth(`${clock}  ${oneLine(run.name)}${tag}`, leftBudget, "…");
    const gap = Math.max(1, innerWidth - visibleWidth(leftPlain) - statusW);

    const rowInner =
      theme.fg("dim", leftPlain.slice(0, clock.length)) +
      leftPlain.slice(clock.length) +
      " ".repeat(gap) +
      theme.fg(status.color, statusPlain);

    lines.push(wrap(rowInner));
  }

  if (subagents.some((run) => run.mode === "interactive")) {
    lines.push(wrap(INTERACTIVE_FINISH_LINE));
  }
  lines.push(theme.fg(borderColor, `╰${"─".repeat(width - 2)}╯`));
  return lines;
}

export function createWidgetController(options: {
  runtime: RuntimeState;
  config: RexAgentsConfig;
}) {
  const { runtime, config } = options;

  const updateWidget = (ctx: ExtensionContext | undefined = runtime.liveCtx) => {
    if (!ctx?.ui) return;
    if (!config.status.enabled || runtime.runningSubagents.size === 0) {
      ctx.ui.setWidget(REX_WIDGET_ID, undefined);
      return;
    }
    const items = [...runtime.runningSubagents.values()];
    ctx.ui.setWidget(REX_WIDGET_ID, (_tui, theme) => ({
      render(width: number) {
        return renderSubagentWidgetLines(items, width, theme, Date.now());
      },
      invalidate() {},
    }));
  };

  const startRefresh = (ctx: ExtensionContext) => {
    if (runtime.widgetInterval) clearInterval(runtime.widgetInterval);
    runtime.widgetInterval = null;
    if (!config.status.enabled) return;
    runtime.widgetInterval = setInterval(() => {
      if (runtime.runningSubagents.size > 0) updateWidget(runtime.liveCtx ?? ctx);
    }, 1000);
    runtime.widgetInterval.unref?.();
  };

  return { updateWidget, startRefresh };
}
