import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { RexAgentsConfig } from "../core/config.ts";
import { oneLine } from "../core/host-text.ts";
import { projectLifecycle } from "../core/lifecycle.ts";
import { INTERACTIVE_FINISH_LINE } from "../core/mode.ts";
import type { RunningSubagent, SubagentRuntimeState } from "../core/runner.ts";

export const REX_WIDGET_ID = "rex-agents";
const WIDGET_INTERVAL_SYMBOL = Symbol.for("pi-rex-agents:widget-interval");

export function formatElapsedDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h${String(remMins).padStart(2, "0")}m`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatShortDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h`;
}

export function buildWidgetHeaderLine(
  width: number,
  activeCount: number,
  openCount: number,
  theme: Theme,
): string {
  const borderColor = activeCount === 0 ? "warning" : "accent";
  const title = " Rex Agents ";
  const summary = ` ${activeCount} active · ${openCount} open `;
  const minPlain = `╭─${title}─${summary}─╮`;

  if (width <= 12) {
    return truncateToWidth(theme.fg(borderColor, `╭${"─".repeat(Math.max(0, width - 2))}╮`), width);
  }
  if (visibleWidth(minPlain) > width) {
    const compact = truncateToWidth(`╭─${title}${summary}╮`, width, "…");
    return theme.fg(borderColor, compact);
  }

  const fillCount = Math.max(1, width - visibleWidth(`╭─${title}${summary}─╮`));
  const left = theme.fg(borderColor, "╭─") + theme.bold(theme.fg(borderColor, title));
  const mid = theme.fg(borderColor, "─".repeat(fillCount));
  const right =
    theme.fg("muted", summary) + theme.fg(borderColor, "─╮");
  return truncateToWidth(left + mid + right, width);
}

export function buildWidgetFooterLine(
  width: number,
  activeCount: number,
  theme: Theme,
): string {
  const borderColor = activeCount === 0 ? "warning" : "accent";
  if (width <= 2) return truncateToWidth(theme.fg(borderColor, "╰╯"), width);
  return theme.fg(borderColor, `╰${"─".repeat(width - 2)}╯`);
}

function formatRowStatus(run: RunningSubagent, now: number): { text: string; color: "accent" | "warning" | "error" | "muted" | "dim" } {
  const proj = projectLifecycle(run.lifecycle, now);
  if (run.persistent && run.persistentState?.status === "idle") {
    return {
      text: `idle (${run.persistentState.completedTasks} done)`,
      color: "muted",
    };
  }
  if (run.persistent && run.persistentState?.status === "stop-pending") {
    return { text: "stopping…", color: "warning" };
  }
  const dur = formatShortDuration(proj.stateDurationMs);
  const label = proj.detail ? `${proj.label} · ${oneLine(proj.detail)}` : proj.label;
  const full = `${label} ${dur}`;

  if (proj.label === "blocked" || proj.label === "interrupted" || proj.label === "waiting for you") {
    return { text: full, color: "warning" };
  }
  if (proj.label === "stalled" || proj.label === "cancel unconfirmed") {
    return { text: full, color: "error" };
  }
  if (proj.isActive) {
    return { text: full, color: "accent" };
  }
  return { text: full, color: "dim" };
}

export function renderSubagentWidgetLines(
  subagents: readonly RunningSubagent[],
  width: number,
  theme: Theme,
  now = Date.now(),
): string[] {
  if (subagents.length === 0 || width < 10) return [];

  let activeCount = 0;
  let openCount = 0;
  for (const run of subagents) {
    const proj = projectLifecycle(run.lifecycle, now);
    if (run.persistent && run.persistentState?.status === "idle") {
      openCount += 1;
    } else if (proj.isActive) {
      activeCount += 1;
    } else {
      openCount += 1;
    }
  }

  const borderColor = activeCount === 0 ? "warning" : "accent";
  const lines: string[] = [buildWidgetHeaderLine(width, activeCount, openCount, theme)];
  const innerWidth = Math.max(1, width - 4);

  for (const run of subagents) {
    const proj = projectLifecycle(run.lifecycle, now);
    const clock = formatElapsedDuration(proj.elapsedMs);
    const tag = run.agent ? ` (${run.agent})` : run.persistent ? " (specialist)" : "";
    const status = formatRowStatus(run, now);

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

    const line =
      theme.fg(borderColor, "│ ") +
      truncateToWidth(rowInner, innerWidth, "…") +
      theme.fg(borderColor, " │");
    lines.push(truncateToWidth(line, width));
  }

  if (subagents.some((run) => run.mode === "interactive")) {
    const note = truncateToWidth(INTERACTIVE_FINISH_LINE, innerWidth, "…");
    const gap = Math.max(0, innerWidth - visibleWidth(note));
    const noteLine =
      theme.fg(borderColor, "│ ") + note + " ".repeat(gap) + theme.fg(borderColor, " │");
    lines.push(truncateToWidth(noteLine, width));
  }

  lines.push(buildWidgetFooterLine(width, activeCount, theme));
  return lines;
}

export function createWidgetController(options: {
  runtime: SubagentRuntimeState;
  config: RexAgentsConfig;
}) {
  const { runtime, config } = options;

  const stopRefresh = () => {
    const g = globalThis as Record<symbol, ReturnType<typeof setInterval> | null | undefined>;
    const prev = g[WIDGET_INTERVAL_SYMBOL];
    if (prev) {
      clearInterval(prev);
      g[WIDGET_INTERVAL_SYMBOL] = null;
    }
  };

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
    stopRefresh();
    if (!config.status.enabled) return;
    const g = globalThis as Record<symbol, ReturnType<typeof setInterval> | null | undefined>;
    const timer = setInterval(() => {
      if (runtime.runningSubagents.size > 0) {
        updateWidget(runtime.liveCtx ?? ctx);
      }
    }, 1000);
    timer.unref?.();
    g[WIDGET_INTERVAL_SYMBOL] = timer;
  };

  return { updateWidget, startRefresh, stopRefresh };
}
