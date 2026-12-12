import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runAcceptCommand } from "../core/accept.ts";
import {
  writeActivitySnapshotAtomic,
  writeExitSidecarAtomic,
  writePingSidecarAtomic,
  type ExitSidecarPayload,
} from "../core/completion.ts";
import { oneLine } from "../core/host-text.ts";
import type { ActivitySnapshot } from "../core/lifecycle.ts";
import { CHILD_INTERACTIVE_FINISH_LINE, isAgentMode } from "../core/mode.ts";
import { hasActiveChildren } from "../core/runtime.ts";
import { findLastAssistantMessage } from "../core/session.ts";

type AssistantMessage = { role?: string; stopReason?: string; errorMessage?: unknown };

type PendingToolCompletion =
  | { kind: "done"; summary?: string; queuedAtToolSeq: number; subsequentToolFailed?: string }
  | { kind: "ping"; message: string; queuedAtToolSeq: number; subsequentToolFailed?: string };

const COMPLETED_EXITS_SYMBOL = Symbol.for("pi-rex-agents:child-completed-exits");
const PAUSED_EXITS_SYMBOL = Symbol.for("pi-rex-agents:child-paused-exits");
const SHUTDOWN_ACCEPT_WAIT_MS = 2_000;

function getExitStateSet(sym: symbol): Set<string> {
  const globals = globalThis as Record<symbol, Set<string> | undefined>;
  return globals[sym] ??= new Set();
}

function canonicalPath(path: string): string {
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(path) : realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function findLatestAssistantError(messages: readonly AssistantMessage[] = []) {
  let latestAssistant: AssistantMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "assistant") {
      latestAssistant = message;
      break;
    }
  }
  if (!latestAssistant) {
    return {
      errorMessage: "Subagent settled without a completed assistant response.",
      stopReason: "missing" as const,
    };
  }
  if (latestAssistant.stopReason === "stop") return null;

  const text = typeof latestAssistant.errorMessage === "string" && latestAssistant.errorMessage.trim();
  if (latestAssistant.stopReason === "length") {
    return {
      errorMessage: text || "Subagent response was truncated due to token limit (stopReason=length).",
      stopReason: "length" as const,
    };
  }
  if (latestAssistant.stopReason === "error") {
    return {
      errorMessage: text || "Subagent agent loop ended with stopReason=error.",
      stopReason: "error" as const,
    };
  }
  const reason = latestAssistant.stopReason || "unknown";
  return {
    errorMessage: text || `Subagent agent loop did not finish cleanly (stopReason=${reason}).`,
    stopReason: reason,
  };
}

export function buildCompletionSidecar(
  messages?: readonly AssistantMessage[],
  options?: { keepOpen?: boolean; summary?: string },
): ExitSidecarPayload {
  const error = findLatestAssistantError(messages);
  return error
    ? { type: "error", errorMessage: error.errorMessage, keepOpen: true }
    : { type: "done", summary: options?.summary || undefined, keepOpen: options?.keepOpen };
}

export function parseDeniedToolsEnv(rawValue?: string): string[] {
  return (rawValue ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

function toolResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) };
}

async function waitBounded(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.then(() => {}, () => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export default function (pi: ExtensionAPI) {
  const label = process.env.PI_REX_AGENT_AGENT?.trim() || process.env.PI_REX_AGENT_NAME?.trim() || "rex-agent";
  const sessionFile = process.env.PI_REX_AGENT_SESSION?.trim();
  const exitFile = process.env.PI_REX_AGENT_EXIT_FILE?.trim();
  const activityFile = process.env.PI_REX_AGENT_ACTIVITY_FILE?.trim();
  const rawOffset = Number.parseInt(process.env.PI_REX_AGENT_SESSION_OFFSET ?? "0", 10);
  const sessionOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  const rawPrelude = Number.parseInt(process.env.PI_REX_AGENT_PRELUDE_TURNS ?? "0", 10);
  let preludeTurnsRemaining = Number.isFinite(rawPrelude) && rawPrelude > 0 ? rawPrelude : 0;
  const isWorktree = process.env.PI_REX_AGENT_WORKTREE === "1";
  const closeOnDone = !isWorktree && process.env.PI_REX_AGENT_CLOSE_ON_DONE !== "0";
  const accept = process.env.PI_REX_AGENT_ACCEPT_CMD?.trim();
  const rawAcceptTimeout = Number.parseInt(process.env.PI_REX_AGENT_ACCEPT_TIMEOUT_MS ?? "", 10);
  const acceptTimeoutMs = Number.isInteger(rawAcceptTimeout) && rawAcceptTimeout >= 1 ? rawAcceptTimeout : undefined;
  const rawMode = process.env.PI_REX_AGENT_MODE?.trim();
  const mode = isAgentMode(rawMode) ? rawMode : "task";
  const denied = new Set(parseDeniedToolsEnv(process.env.PI_DENY_TOOLS));

  const completedExits = getExitStateSet(COMPLETED_EXITS_SYMBOL);
  const pausedExits = getExitStateSet(PAUSED_EXITS_SYMBOL);
  const expectedCanonicalSession = sessionFile ? canonicalPath(sessionFile) : undefined;
  let boundToManagedSession = true;
  let finishing = false;
  let agentBusy = false;
  let inFlightTools = 0;
  let toolSeq = 0;
  let pendingToolCompletion: PendingToolCompletion | null = null;
  let acceptRetries = 0;
  let expanded = false;
  let lastMessages: readonly AssistantMessage[] = [];
  let lastActivityWrite = 0;
  let activeAcceptController: AbortController | null = null;
  let activeAcceptPromise: Promise<unknown> | null = null;

  function isCompleted(): boolean {
    return Boolean(exitFile && completedExits.has(exitFile));
  }

  function isPausedForUser(): boolean {
    return Boolean(exitFile && pausedExits.has(exitFile));
  }

  function emitActivity(state: ActivitySnapshot["state"], toolName?: string, force = false): void {
    if (!activityFile || !boundToManagedSession) return;
    const ts = Date.now();
    if (!force && ts - lastActivityWrite < 250) return;
    lastActivityWrite = ts;
    try {
      writeActivitySnapshotAtomic(activityFile, { ts, state, ...(toolName ? { toolName } : {}) });
    } catch {
      // Activity is best-effort. Completion uses a separate file.
    }
  }

  function renderToolsWidget(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    if (!boundToManagedSession) {
      ctx.ui.setWidget("rex-agent-tools", undefined);
      return;
    }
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
      if (mode === "interactive" || isPausedForUser()) lines.push(CHILD_INTERACTIVE_FINISH_LINE);
      return new Text(lines.join("\n"), 1, 0);
    });
  }

  function publishSidecar(payload: ExitSidecarPayload, { terminal }: { terminal: boolean }): void {
    if (!exitFile) throw new Error("Missing PI_REX_AGENT_EXIT_FILE.");
    // Non-terminal worktree pings use a separate channel so consuming a ping can never delete a terminal done report.
    if (!terminal && payload.type === "ping") {
      writePingSidecarAtomic(exitFile, { ...payload, type: "ping" });
    } else {
      // Write sidecar BEFORE marking completed so a write failure never poisons future completion attempts.
      writeExitSidecarAtomic(exitFile, payload);
      if (terminal) {
        completedExits.add(exitFile);
      }
    }
    emitActivity(
      payload.type === "error" ? "error" : payload.type === "ping" && !terminal ? "waiting-user" : "done",
      undefined,
      true,
    );
  }

  function sessionSummary(): string | undefined {
    return sessionFile ? findLastAssistantMessage(sessionFile, sessionOffset) ?? undefined : undefined;
  }

  async function runChildAcceptCheck(cwd: string, signal?: AbortSignal) {
    if (!accept) return null;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort(signal.reason);
    activeAcceptController = controller;
    const promise = runAcceptCommand(accept, cwd, { timeoutMs: acceptTimeoutMs, signal: controller.signal });
    activeAcceptPromise = promise;
    try {
      return await promise;
    } finally {
      if (activeAcceptController === controller) activeAcceptController = null;
      if (activeAcceptPromise === promise) activeAcceptPromise = null;
      signal?.removeEventListener("abort", onAbort);
    }
  }

  function checkManagedGuard(): string | null {
    if (!exitFile) return "Error: this command is only available inside a Rex subagent session.";
    if (!boundToManagedSession) {
      return "Error: this session is no longer the managed Rex child session (switched away via /new, /resume, or /fork).";
    }
    if (isCompleted()) return "This subagent has already recorded completion for its parent.";
    if (finishing) return "Completion is already in progress.";
    if (pendingToolCompletion) return "Completion is already queued for the end of the current turn.";
    if (hasActiveChildren()) return "Cannot finish while child subagents are still running.";
    return null;
  }

  pi.registerShortcut("ctrl+j", {
    description: "Toggle Rex child tools widget",
    handler(ctx) {
      expanded = !expanded;
      renderToolsWidget(ctx);
    },
  });
  pi.on("tool_call", (event) => {
    if (boundToManagedSession && denied.has(event.toolName)) {
      return { block: true, reason: `Tool "${event.toolName}" is denied by this subagent's tool policy.` };
    }
  });
  pi.on("session_start", (_event, ctx) => {
    const currentFile = ctx.sessionManager?.getSessionFile?.();
    if (expectedCanonicalSession && currentFile && canonicalPath(currentFile) !== expectedCanonicalSession) {
      boundToManagedSession = false;
      pendingToolCompletion = null;
      renderToolsWidget(ctx);
      return;
    }
    boundToManagedSession = true;
    const active = pi.getActiveTools();
    const allowed = active.filter((name) => !denied.has(name));
    if (allowed.length !== active.length) pi.setActiveTools(allowed);
    renderToolsWidget(ctx);
    emitActivity("starting", undefined, true);
  });
  pi.on("session_shutdown", async (event) => {
    pendingToolCompletion = null;
    if (
      boundToManagedSession &&
      exitFile &&
      !isCompleted() &&
      (event.reason === "new" || event.reason === "resume" || event.reason === "fork")
    ) {
      try {
        publishSidecar(
          {
            type: "error",
            errorMessage: `Subagent left its managed session via /${event.reason} before completing.`,
            keepOpen: true,
          },
          { terminal: true },
        );
      } catch {
        // Best-effort notice before session replacement.
      }
      boundToManagedSession = false;
    }
    const acceptPromise = activeAcceptPromise;
    activeAcceptController?.abort(new Error(`Session shutting down (${event.reason})`));
    if (acceptPromise) {
      await waitBounded(acceptPromise, SHUTDOWN_ACCEPT_WAIT_MS);
    }
  });
  pi.on("agent_start", () => {
    agentBusy = true;
    lastMessages = [];
    emitActivity("active", undefined, true);
  });
  pi.on("tool_execution_start", (event) => {
    inFlightTools += 1;
    toolSeq += 1;
    emitActivity("active", oneLine(event.toolName), true);
  });
  pi.on("tool_execution_end", (event) => {
    inFlightTools = Math.max(0, inFlightTools - 1);
    if (
      pendingToolCompletion &&
      toolSeq > pendingToolCompletion.queuedAtToolSeq &&
      event?.isError === true
    ) {
      pendingToolCompletion.subsequentToolFailed = oneLine(event.toolName || "tool");
    }
    emitActivity("active");
  });
  pi.on("agent_end", (event) => {
    agentBusy = false;
    lastMessages = event.messages;
  });

  pi.on("agent_settled", async (event, ctx) => {
    agentBusy = false;
    inFlightTools = 0;
    if (!boundToManagedSession) {
      pendingToolCompletion = null;
      return;
    }
    if (event.aborted) {
      pendingToolCompletion = null;
      return emitActivity("interrupted", undefined, true);
    }
    if (isCompleted() || finishing) return;

    if (pendingToolCompletion) {
      const pending = pendingToolCompletion;
      pendingToolCompletion = null;
      if (hasActiveChildren()) return emitActivity("waiting-child", undefined, true);

      finishing = true;
      try {
        if (pending.kind === "ping") {
          if (!boundToManagedSession || isCompleted()) return;
          publishSidecar({ type: "ping", message: pending.message, keepOpen: false }, { terminal: true });
          ctx.shutdown();
          return;
        }

        const latestErr = lastMessages.length > 0 ? findLatestAssistantError(lastMessages) : null;
        const subsequentFailureReason = pending.subsequentToolFailed
          ? `Subsequent tool "${pending.subsequentToolFailed}" failed after rex_agent_done was queued.`
          : latestErr && (latestErr.stopReason === "error" || latestErr.stopReason === "aborted" || latestErr.stopReason === "length")
            ? `Agent turn failed after rex_agent_done was queued: ${latestErr.errorMessage}`
            : null;
        if (subsequentFailureReason) {
          if (mode === "task" && !isPausedForUser()) {
            publishSidecar(
              {
                type: "error",
                errorMessage: subsequentFailureReason,
                summary: pending.summary || sessionSummary(),
                keepOpen: true,
              },
              { terminal: true },
            );
            return;
          }
          ctx.ui?.notify?.(
            `Queued completion was cancelled: ${subsequentFailureReason} Fix and run /rex-done again.`,
            "error",
          );
          emitActivity("waiting-user", undefined, true);
          return;
        }

        if (accept && toolSeq > pending.queuedAtToolSeq) {
          const recheck = await runChildAcceptCheck(ctx.cwd);
          if (isCompleted() || !boundToManagedSession || !recheck || recheck.aborted) return;
          if (recheck.exitCode !== 0 || recheck.timedOut || recheck.error) {
            const detail = recheck.output || recheck.error || `Exited with status ${recheck.exitCode ?? "null"}`;
            if (mode === "task" && !isPausedForUser() && acceptRetries < 2) {
              acceptRetries += 1;
              emitActivity("active", "accept-retry", true);
              pi.sendUserMessage([
                `Tools ran after rex_agent_done and the required accept check (\`${accept}\`) failed (attempt ${acceptRetries}/2, exit=${recheck.exitCode ?? "null"}).`,
                "Fix the issues and verify again before finishing:",
                detail,
              ].join("\n\n"));
              return;
            }
            if (mode === "task" && !isPausedForUser()) {
              publishSidecar(
                {
                  type: "error",
                  errorMessage: `Accept check \`${accept}\` failed after rex_agent_done (exit=${recheck.exitCode ?? "null"}).\n\n${detail}`,
                  summary: pending.summary || sessionSummary(),
                  keepOpen: true,
                },
                { terminal: true },
              );
              return;
            }
            ctx.ui?.notify?.(
              `Cannot complete yet: tools ran after rex_agent_done and accept check \`${accept}\` failed (exit=${recheck.exitCode ?? "null"}).`,
              "error",
            );
            emitActivity("waiting-user", undefined, true);
            return;
          }
        }

        if (!boundToManagedSession || isCompleted() || hasActiveChildren()) return;
        publishSidecar(
          { type: "done", keepOpen: !closeOnDone, summary: pending.summary || sessionSummary() },
          { terminal: true },
        );
        if (closeOnDone) ctx.shutdown();
        return;
      } finally {
        finishing = false;
      }
    }

    if (preludeTurnsRemaining > 0) {
      preludeTurnsRemaining -= 1;
      return;
    }
    if (hasActiveChildren()) return emitActivity("waiting-child", undefined, true);
    if (mode !== "task" || isPausedForUser()) return emitActivity("waiting-user", undefined, true);

    finishing = true;
    try {
      const payload = buildCompletionSidecar(lastMessages, { keepOpen: !closeOnDone });
      if (accept && payload.type !== "error") {
        const check = await runChildAcceptCheck(ctx.cwd);
        if (isCompleted() || !boundToManagedSession || !check || check.aborted) return;
        if (check.exitCode !== 0 || check.timedOut || check.error) {
          if (acceptRetries < 2) {
            acceptRetries += 1;
            emitActivity("active", "accept-retry", true);
            pi.sendUserMessage([
              `The required accept check (\`${accept}\`) failed (attempt ${acceptRetries}/2, exit=${check.exitCode ?? "null"}).`,
              "Fix the issues and verify again before finishing:",
              check.output || check.error || "(no output)",
            ].join("\n\n"));
            return;
          }
          const detail = check.output || check.error || `Exited with status ${check.exitCode ?? "null"}`;
          publishSidecar(
            {
              type: "error",
              errorMessage: `Accept check \`${accept}\` failed after 2 retries (exit=${check.exitCode ?? "null"}).\n\n${detail}`,
              summary: sessionSummary(),
              keepOpen: true,
            },
            { terminal: true },
          );
          return;
        }
      }

      if (payload.type === "done") payload.summary = sessionSummary();
      publishSidecar(payload, { terminal: true });
      if (payload.type === "done" && closeOnDone) ctx.shutdown();
    } finally {
      finishing = false;
    }
  });

  async function finish(
    ctx: ExtensionContext,
    { summary, signal, deferIfBusy }: { summary?: string; signal?: AbortSignal; deferIfBusy: boolean },
  ) {
    const blocked = checkManagedGuard();
    if (blocked) return { text: blocked, isError: true };

    if (!deferIfBusy) {
      const ctxIdle = typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
      if (agentBusy || inFlightTools > 0 || !ctxIdle) {
        return {
          text: "Cannot finish while the agent or a tool is still running. Wait for it to settle or interrupt the turn first.",
          isError: true,
        };
      }
    }

    finishing = true;
    try {
      const check = await runChildAcceptCheck(ctx.cwd, signal);
      if (check?.aborted) {
        return { text: "Accept check was aborted before completion.", isError: true };
      }
      if (check && (check.exitCode !== 0 || check.timedOut || check.error)) {
        return {
          text: `Cannot complete yet: accept check \`${accept}\` failed (exit=${check.exitCode ?? "null"}).\n${check.output || check.error || ""}`,
          isError: true,
        };
      }
      if (!boundToManagedSession) {
        return {
          text: "Error: this session is no longer the managed Rex child session (switched away via /new, /resume, or /fork).",
          isError: true,
        };
      }
      if (isCompleted()) {
        return { text: "This subagent has already recorded completion for its parent.", isError: true };
      }

      if (deferIfBusy && (agentBusy || inFlightTools > 1)) {
        pendingToolCompletion = {
          kind: "done",
          summary: summary?.trim() || undefined,
          queuedAtToolSeq: toolSeq,
        };
        return {
          text: "Completion queued; final result will be delivered to the parent once the current turn and tool batch finish.",
          isError: false,
        };
      }

      publishSidecar(
        { type: "done", keepOpen: !closeOnDone, summary: summary?.trim() || sessionSummary() },
        { terminal: true },
      );
      if (closeOnDone) setTimeout(() => ctx.shutdown(), 50).unref?.();
      return {
        text: closeOnDone
          ? "Recorded completion for parent; requesting session shutdown."
          : "Recorded completion for parent (pane kept open for follow-up).",
        isError: false,
      };
    } catch (error) {
      return {
        text: `Failed to record completion: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    } finally {
      finishing = false;
    }
  }

  pi.registerTool({
    name: "rex_agent_done",
    label: "Rex Agent Done",
    executionMode: "sequential",
    description: "Mark this Rex subagent task complete and return your result to the parent session.",
    parameters: Type.Object({
      summary: Type.Optional(Type.String({ description: "Summary of findings, changes, and verification" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const result = await finish(ctx, { summary: params.summary, signal, deferIfBusy: true });
      return toolResult(result.text, result.isError);
    },
  });
  pi.registerCommand("rex-done", {
    description: "Finish this Rex child and return the result to the parent",
    async handler(args, ctx) {
      const result = await finish(ctx, { summary: args, deferIfBusy: false });
      ctx.ui.notify(result.text, result.isError ? "error" : "info");
    },
  });
  pi.registerTool({
    name: "rex_agent_ping",
    label: "Rex Agent Ping",
    executionMode: "sequential",
    description: isWorktree
      ? "Ask the parent/user for help and pause auto-completion so work can continue in this worktree pane until /rex-done."
      : "Ask the parent for help and exit so it can continue with rex_agent({ resumeSession }).",
    parameters: Type.Object({ message: Type.String({ description: "Question or blocker to share with the parent" }) }),
    async execute(_id, { message }, _signal, _onUpdate, ctx) {
      const blocked = checkManagedGuard();
      if (blocked) return toolResult(blocked, true);
      try {
        if (isWorktree) {
          publishSidecar({ type: "ping", message: message.trim(), keepOpen: true }, { terminal: false });
          if (exitFile) pausedExits.add(exitFile);
          renderToolsWidget(ctx);
          return toolResult(
            "Help request sent to parent. Auto-completion is paused — resolve in this worktree pane and finish with /rex-done or rex_agent_done.",
          );
        }
        if (agentBusy || inFlightTools > 1) {
          pendingToolCompletion = {
            kind: "ping",
            message: message.trim(),
            queuedAtToolSeq: toolSeq,
          };
          return toolResult("Help request queued; it will be sent to the parent once the current turn finishes.");
        }
        publishSidecar({ type: "ping", message: message.trim(), keepOpen: false }, { terminal: true });
        setTimeout(() => ctx.shutdown(), 50).unref?.();
        return toolResult("Help request recorded for parent; requesting shutdown so parent can resume with guidance.");
      } catch (error) {
        return toolResult(`Failed to record help request: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  });
}
