import { formatAcceptLine, verifyAcceptInParent } from "./accept.ts";
import { DEFAULT_POLL_INTERVAL_MS, resolvePaneKeepOpen, waitForCompletion } from "./completion.ts";
import { encodeHostValue, sanitizeReportBody } from "./host-text.ts";
import { markTerminalOutcome, observeActivity, observeBlockInspection } from "./lifecycle.ts";
import { deliverCustomMessage, REX_RESULT_MESSAGE_TYPE, type RunnerDependencies, type RunningSubagent, type SubagentResultDetails } from "./runtime.ts";
import { findLastAssistantMessage } from "./session.ts";
import { inspectWorktree, upsertWorktreeRecord } from "./worktree.ts";

export function formatResultMessageContent(details: SubagentResultDetails): string {
  const { outcome, summary, worktree } = details;
  const name = encodeHostValue(details.name, 80);
  const status = {
    "help-request": "needs help",
    cancelled: "was cancelled",
    failed: "failed",
    completed: "completed",
  }[outcome];
  const meta = [
    `id=${details.id}`,
    details.model ? `model=${details.model} (${details.thinking})` : "model=from session",
    `duration=${Math.round(details.durationMs / 1000)}s`,
    formatAcceptLine(details.acceptResult),
    `session=${encodeHostValue(details.sessionFile, 300)}`,
  ];
  if (worktree) {
    meta.push(`worktree=${encodeHostValue(worktree.path, 300)} (branch=${encodeHostValue(worktree.branch, 120)}, state=${worktree.cleanState}, commitsAhead=${worktree.commitsAhead ?? "unknown"}, rexSession=${worktree.rexSessionId ?? "none"})`);
  } else if (details.keepOpen) {
    meta.push(`paneOpen=true (session=${details.sessionId}, block=${details.blockId})`);
  }
  let body = summary || "(no output)";
  if (outcome === "help-request") body = details.pingMessage || "No help message provided.";
  if (outcome === "failed") {
    body = details.errorMessage ?? "Unknown failure";
    if (summary) body += `\n\nLast output:\n${summary}`;
  }
  const kind = { "help-request": "help-request", cancelled: "cancelled", failed: "error", completed: "result" }[outcome];
  return [
    `Rex subagent "${name}" ${status}.`, meta.join(" | "),
    `<rex_agent_report from="${name}" kind="${kind}">`, sanitizeReportBody(body), "</rex_agent_report>",
  ].join("\n");
}

export async function monitorRun(deps: RunnerDependencies, running: RunningSubagent, agentDir: string): Promise<void> {
  const { runtime, surface } = deps;
  const { id, name, agent, plan, sessionFile, rexSessionId, blockId, worktree, accept } = running;
  const { signal } = running.abortController;
  const details: SubagentResultDetails = {
    id, name, agent, sessionFile, sessionId: rexSessionId, blockId,
    model: plan?.model, thinking: plan?.thinking, durationMs: 0,
    outcome: "failed", keepOpen: true, summary: "", acceptResult: { verdict: "skipped", command: accept?.run },
  };

  try {
    try {
      const completion = await waitForCompletion(signal, {
        sessionFile, sentinelFile: running.sentinelFile, activityFile: running.activityFile,
        intervalMs: DEFAULT_POLL_INTERVAL_MS,
        inspectBlock: () => surface.inspectBlock(rexSessionId, blockId, signal),
        onActivitySnapshot: (snapshot) => {
          running.lifecycle = observeActivity(running.lifecycle, snapshot);
        },
        onBlockInspection: (inspection, observedAt) => {
          running.lifecycle = observeBlockInspection(running.lifecycle, inspection, observedAt);
        },
      });
      signal.throwIfAborted();
      const requestedAt = running.lifecycle.cancelRequestedAt;
      if (requestedAt !== undefined) {
        details.outcome = "cancelled";
        details.cancellation = { requestedAt, confirmedAt: Date.now(), termination: "confirmed" };
      } else if (completion.reason === "ping") {
        details.outcome = "help-request";
      } else {
        details.outcome = completion.reason === "error" || completion.exitCode !== 0 ? "failed" : "completed";
      }
      const failed = details.outcome === "failed";
      details.errorMessage = completion.errorMessage;
      details.pingMessage = completion.pingMessage;
      details.summary = completion.summary ?? findLastAssistantMessage(sessionFile) ?? "";
      details.keepOpen = resolvePaneKeepOpen({
        failed, requestedKeepOpen: completion.keepOpen, closeOnDone: running.closeOnDone, worktree: !!worktree,
      });
      running.lifecycle = markTerminalOutcome(running.lifecycle, details.outcome === "help-request" ? "completed" : details.outcome);
      details.acceptResult = await verifyAcceptInParent({ accept, cwd: running.cwd, childOutcome: details.outcome, signal });
      signal.throwIfAborted();
      if (worktree) {
        const record = { ...worktree, status: details.cancellation ? "cancelled" as const : "retained" as const };
        upsertWorktreeRecord(record, agentDir);
        const { headSha, commitsAhead, cleanState } = await inspectWorktree(record);
        const { path, branch, baseSha, rexSessionId: sessionId } = record;
        details.worktree = { path, branch, baseSha, headSha, commitsAhead, cleanState, rexSessionId: sessionId };
      }
    } catch (error) {
      if (signal.aborted) return;
      details.outcome = "failed";
      details.keepOpen = true;
      details.summary ||= findLastAssistantMessage(sessionFile) ?? "";
      details.errorMessage = error instanceof Error ? error.message : String(error);
      running.lifecycle = markTerminalOutcome(running.lifecycle, "failed");
    }

    if (signal.aborted || running.lifecycle.delivery === "suppressed") return;
    if (details.outcome === "failed" && !details.summary) {
      details.summary = (await surface.readScreen(rexSessionId, blockId, 120).catch(() => "")).trim();
    }
    if (!details.keepOpen && !worktree) await surface.closeBlock(rexSessionId, blockId).catch(() => {});
    if (signal.aborted) return;
    details.durationMs = running.lifecycle.frozenElapsedMs ?? Date.now() - running.lifecycle.startedAt;
    running.lifecycle.delivery = "delivered";
    deliverCustomMessage(runtime, REX_RESULT_MESSAGE_TYPE, formatResultMessageContent(details), details);
  } finally {
    runtime.runningSubagents.delete(id);
    runtime.onWidgetChange?.();
  }
}
