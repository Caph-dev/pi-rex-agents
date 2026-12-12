import { existsSync } from "node:fs";
import { formatAcceptFailureMessage, formatAcceptLine, verifyAcceptInParent } from "./accept.ts";
import {
  confirmBlockEnded,
  DEFAULT_POLL_INTERVAL_MS,
  resolvePaneKeepOpen,
  waitForCompletion,
  type CompletionResult,
} from "./completion.ts";
import { encodeHostValue, sanitizeReportBody } from "./host-text.ts";
import { markCancelConfirmed, markTerminalOutcome, observeActivity, observeBlockInspection } from "./lifecycle.ts";
import {
  deliverCustomMessage, REX_RESULT_MESSAGE_TYPE,
  type RunnerDependencies, type RunningSubagent, type SubagentResultDetails,
} from "./runtime.ts";
import { findLastAssistantMessage, releaseSessionLock, updateSessionLock } from "./session.ts";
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

function classifyCompletion(running: RunningSubagent, completion: CompletionResult): {
  outcome: SubagentResultDetails["outcome"];
  errorMessage?: string;
  cancelled: boolean;
} {
  // Explicit child sidecars are authoritative completion facts (never overwritten by a racing stop request).
  if (completion.reason === "done") {
    return { outcome: "completed", cancelled: false };
  }
  if (completion.reason === "ping") {
    return { outcome: "help-request", cancelled: false };
  }
  if (completion.reason === "error" && completion.fromSidecar) {
    return { outcome: "failed", errorMessage: completion.errorMessage, cancelled: false };
  }
  // Process exit / block disappearance without a completion sidecar while cancellation was requested = confirmed cancel.
  if (running.lifecycle.cancelRequestedAt !== undefined) {
    return { outcome: "cancelled", cancelled: true };
  }
  // Bare sentinel exit (including code 0) is NOT proof of task completion.
  if (completion.reason === "sentinel") {
    const errorMessage =
      running.mode === "interactive"
        ? "Interactive subagent exited without reporting completion via /rex-done or rex_agent_done."
        : "Subagent exited (code 0) without recording a completion report. Check the child pane for startup errors or an interrupted turn.";
    return { outcome: "failed", errorMessage, cancelled: false };
  }
  return { outcome: "failed", errorMessage: completion.errorMessage, cancelled: false };
}

export async function monitorRun(deps: RunnerDependencies, running: RunningSubagent, agentDir: string): Promise<void> {
  const { runtime, surface } = deps;
  const { id, name, agent, plan, sessionFile, exitSidecarFile, rexSessionId, blockId, worktree, accept } = running;
  const { signal } = running.abortController;
  const details: SubagentResultDetails = {
    id, name, agent, sessionFile, sessionId: rexSessionId, blockId,
    model: plan?.model, thinking: plan?.thinking, durationMs: 0,
    outcome: "failed", keepOpen: true, summary: "", acceptResult: { verdict: "skipped", command: accept?.run },
  };
  const sessionOffset = running.initialSessionBytes ?? 0;
  let completionFromSidecar = false;
  let blockAlreadyClosed = false;
  let closeBlockSucceeded = false;
  let childConfirmedEnded = false;

  try {
    try {
      let completion: CompletionResult;
      for (;;) {
        completion = await waitForCompletion(signal, {
          exitFile: exitSidecarFile,
          sentinelFile: running.sentinelFile,
          activityFile: running.activityFile,
          intervalMs: DEFAULT_POLL_INTERVAL_MS,
          inspectBlock: () => surface.inspectBlock(rexSessionId, blockId, signal),
          onActivitySnapshot: (snapshot) => {
            const next = observeActivity(running.lifecycle, snapshot);
            if (next !== running.lifecycle) {
              const changed = next.stateSince !== running.lifecycle.stateSince;
              running.lifecycle = next;
              if (changed) runtime.onWidgetChange?.();
            }
          },
          onBlockInspection: (inspection, observedAt) => {
            const next = observeBlockInspection(running.lifecycle, inspection, observedAt);
            if (next !== running.lifecycle) {
              const changed = next.stateSince !== running.lifecycle.stateSince;
              running.lifecycle = next;
              if (changed) runtime.onWidgetChange?.();
            }
          },
          onWakeRegistrar: (wake) => {
            running.wakeMonitor = wake;
          },
        });
        signal.throwIfAborted();

        // Worktree ping is non-exiting: notify the parent with help-request and keep monitoring until /rex-done or stop.
        if (completion.reason === "ping" && worktree) {
          const wtInfo = await inspectWorktree(worktree);
          const helpDetails: SubagentResultDetails = {
            ...details,
            outcome: "help-request",
            keepOpen: true,
            pingMessage: completion.pingMessage || "Subagent requested guidance in worktree pane.",
            durationMs: Math.max(0, Date.now() - running.lifecycle.startedAt),
            acceptResult: accept?.run ? { verdict: "skipped", command: accept.run } : { verdict: "none" },
            worktree: {
              path: worktree.path,
              branch: worktree.branch,
              baseSha: worktree.baseSha,
              rexSessionId: worktree.rexSessionId,
              headSha: wtInfo.headSha,
              commitsAhead: wtInfo.commitsAhead,
              cleanState: wtInfo.cleanState,
            },
          };
          running.lifecycle = observeActivity(running.lifecycle, { ts: Date.now(), state: "waiting-user" });
          runtime.onWidgetChange?.();
          deliverCustomMessage(
            runtime,
            REX_RESULT_MESSAGE_TYPE,
            formatResultMessageContent(helpDetails),
            helpDetails,
            running.parentSessionId,
          );
          continue;
        }
        break;
      }

      completionFromSidecar = Boolean(completion.fromSidecar);
      const classified = classifyCompletion(running, completion);
      details.outcome = classified.outcome;
      details.errorMessage = classified.errorMessage;
      if (classified.cancelled) {
        const confirmedAt = Date.now();
        running.lifecycle = markCancelConfirmed(running.lifecycle, confirmedAt);
        const requestedAt = running.lifecycle.cancelRequestedAt ?? confirmedAt;
        details.cancellation = { requestedAt, confirmedAt, termination: "confirmed" };
      }
      details.pingMessage = completion.pingMessage;
      details.summary = completion.summary ?? findLastAssistantMessage(sessionFile, sessionOffset) ?? "";

      if (details.outcome === "completed" && accept?.run?.trim()) {
        running.lifecycle = observeActivity(running.lifecycle, { ts: Date.now(), state: "active", toolName: "accept" });
        runtime.onWidgetChange?.();
        const acceptController = new AbortController();
        const onParentAbort = () => acceptController.abort(signal.reason);
        signal.addEventListener("abort", onParentAbort, { once: true });
        running.acceptAbortController = acceptController;
        let resolveAcceptDone!: () => void;
        running.acceptDonePromise = new Promise<void>((resolve) => { resolveAcceptDone = resolve; });
        try {
          details.acceptResult = await verifyAcceptInParent({
            accept, cwd: running.cwd, childOutcome: details.outcome, signal: acceptController.signal,
          });
        } finally {
          running.acceptAbortController = undefined;
          running.acceptDonePromise = undefined;
          signal.removeEventListener("abort", onParentAbort);
          resolveAcceptDone();
        }
        signal.throwIfAborted();
        if (
          running.lifecycle.cancelRequestedAt !== undefined &&
          acceptController.signal.aborted &&
          details.acceptResult.verdict === "skipped"
        ) {
          let closeErrorMessage: string | undefined;
          if (!existsSync(running.sentinelFile)) {
            blockAlreadyClosed = true;
            try {
              await surface.closeBlock(rexSessionId, blockId);
              closeBlockSucceeded = true;
            } catch (closeErr) {
              closeBlockSucceeded = false;
              closeErrorMessage = closeErr instanceof Error ? closeErr.message : String(closeErr);
            }
          }
          childConfirmedEnded = await confirmBlockEnded({
            sentinelFile: running.sentinelFile,
            rexSessionId,
            blockId,
            inspectBlock: surface.inspectBlock ? (sid, bid) => surface.inspectBlock(sid, bid) : undefined,
            waitMs: 1_500,
            closeSucceededWithoutInspector: closeBlockSucceeded,
          });
          if (childConfirmedEnded) {
            const confirmedAt = Date.now();
            running.lifecycle = markCancelConfirmed(running.lifecycle, confirmedAt);
            details.outcome = "cancelled";
            details.cancellation = {
              requestedAt: running.lifecycle.cancelRequestedAt ?? confirmedAt,
              confirmedAt,
              termination: "confirmed",
            };
          } else {
            details.outcome = "failed";
            details.errorMessage = closeErrorMessage
              ? `Cancelled during accept verification, but closing child Rex block ${blockId} failed: ${closeErrorMessage}`
              : `Cancelled during accept verification, but child Rex block ${blockId} could not be confirmed stopped.`;
            running.stopFailureError = details.errorMessage;
          }
        } else if (details.acceptResult.verdict === "rejected" || details.acceptResult.verdict === "error") {
          details.outcome = "failed";
          details.errorMessage = formatAcceptFailureMessage(details.acceptResult);
          if (acceptController.signal.aborted && details.acceptResult.terminated === false) {
            running.stopFailureError = details.errorMessage;
          }
        }
      } else {
        details.acceptResult = await verifyAcceptInParent({
          accept, cwd: running.cwd, childOutcome: details.outcome, signal,
        });
      }

      const failed = details.outcome === "failed";
      details.keepOpen = resolvePaneKeepOpen({
        failed, requestedKeepOpen: completion.keepOpen, closeOnDone: running.closeOnDone, worktree: !!worktree,
      });
      running.lifecycle = markTerminalOutcome(
        running.lifecycle,
        details.outcome === "help-request" ? "completed" : details.outcome,
      );

      if (worktree) {
        const record = { ...worktree, status: details.cancellation ? "cancelled" as const : "retained" as const };
        await upsertWorktreeRecord(record, agentDir);
        const { headSha, commitsAhead, cleanState } = await inspectWorktree(record);
        const { path, branch, baseSha, rexSessionId: sessionId } = record;
        details.worktree = { path, branch, baseSha, headSha, commitsAhead, cleanState, rexSessionId: sessionId };
      }
    } catch (error) {
      if (signal.aborted) return;
      details.outcome = "failed";
      details.keepOpen = true;
      details.summary ||= findLastAssistantMessage(sessionFile, sessionOffset) ?? "";
      details.errorMessage = error instanceof Error ? error.message : String(error);
      running.lifecycle = markTerminalOutcome(running.lifecycle, "failed");
      if (worktree) {
        try {
          await upsertWorktreeRecord({ ...worktree, status: "retained" }, agentDir);
        } catch {
          // Preserve failure reporting even if registry update fails.
        }
      }
    }

    if (signal.aborted || running.lifecycle.delivery === "suppressed") return;
    // Only capture the Rex block screen for process-level startup/exit failures lacking a trusted child sidecar.
    // Never capture the screen after a child-emitted sidecar (such as session switch via /new or /resume),
    // because the Rex block may now display an unrelated session.
    if (
      details.outcome === "failed" &&
      !details.summary &&
      !completionFromSidecar &&
      details.acceptResult.verdict !== "rejected" &&
      details.acceptResult.verdict !== "error"
    ) {
      details.summary = (await surface.readScreen(rexSessionId, blockId, 120).catch(() => "")).trim();
    }
    if (!blockAlreadyClosed && (details.outcome === "cancelled" || (!details.keepOpen && !worktree))) {
      try {
        await surface.closeBlock(rexSessionId, blockId);
        closeBlockSucceeded = true;
      } catch {
        closeBlockSucceeded = false;
      }
    }
    if (signal.aborted) return;
    details.durationMs = running.lifecycle.frozenElapsedMs ?? Date.now() - running.lifecycle.startedAt;
    const delivery = deliverCustomMessage(
      runtime,
      REX_RESULT_MESSAGE_TYPE,
      formatResultMessageContent(details),
      details,
      running.parentSessionId,
    );
    running.lifecycle.delivery =
      delivery === "sent" ? "delivered" : delivery === "suppressed" ? "suppressed" : "pending";
  } finally {
    running.wakeMonitor = undefined;
    const confirmedEnded =
      childConfirmedEnded ||
      (await confirmBlockEnded({
        sentinelFile: running.sentinelFile,
        rexSessionId,
        blockId,
        inspectBlock: surface.inspectBlock ? (sid, bid) => surface.inspectBlock(sid, bid) : undefined,
        waitMs: 0,
        closeSucceededWithoutInspector: closeBlockSucceeded,
      }));
    if (running.sessionLockToken) {
      if (confirmedEnded) {
        releaseSessionLock(sessionFile, running.sessionLockToken);
      } else {
        // Monitor ended without confirmed Pi exit; keep block metadata so resume inspects live process state.
        try {
          updateSessionLock(sessionFile, running.sessionLockToken, {
            pid: 0,
            rexSessionId,
            rexBlockId: blockId,
          });
        } catch {
          // Leave existing lock intact rather than releasing while block may still be alive.
        }
      }
    }
    if (worktree && signal.aborted) {
      await upsertWorktreeRecord({ ...worktree, status: "retained" }, agentDir).catch(() => {});
    }
    runtime.runningSubagents.delete(id);
    runtime.onWidgetChange?.();
  }
}
