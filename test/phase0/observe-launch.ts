import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExitSidecarPath } from "../../src/core/completion.ts";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { launchSubagent, type SubagentRuntimeState } from "../../src/core/runner.ts";
import { DEFAULT_CHILD_ENTRY_PATH } from "../../src/extension/index.ts";
import { RexClient } from "../../src/rex/cli.ts";
import { RexSurfaceProvider } from "../../src/rex/surface.ts";

export type SmokeKind = "env" | "path";

export type SummaryToken = "env-held" | "stub-ran";

export type CompletionRecord = {
  delivered: boolean;
  token: SummaryToken | null;
  runId: string | null;
  sessionFile: string | null;
  outcome: "completed" | "failed" | "cancelled" | "help-request" | null;
  sidecarDeleted: boolean;
};

export type EnvRecord = {
  seen: Readonly<Record<string, string>>;
};

export type PathRecord = {
  stubRan: boolean;
};

export type SmokeObservation =
  | { kind: "env"; env: EnvRecord; completion: CompletionRecord }
  | { kind: "path"; path: PathRecord; completion: CompletionRecord };

const LAUNCH_DEADLINE_MS = 4_000;

const ALWAYS_EXPORTED = [
  "PI_REX_AGENT_ID",
  "PI_REX_AGENT_NAME",
  "PI_REX_AGENT_CLOSE_ON_DONE",
  "PI_REX_AGENT_DEPTH",
  "PI_REX_AGENT_SESSION",
  "PI_REX_AGENT_ACTIVITY_FILE",
] as const;

const AUTO_EXIT_KEY = "PI_REX_AGENT_AUTO_EXIT";
const STALE_KEY = "PI_REX_AGENT_STALE";
const STALE_VALUE = "from-parent";

const WITNESS_OUTSIDE_PI_REX_AGENT_PREFIX = "PHASE0_STALE_WRAPPED";
const WITNESS_VALUE = "1";

const TOUCHED_ENV = [
  "REX_BLOCK",
  "PATH",
  "PI_BIN",
  "PI_REX_AGENT_DEPTH",
  "PI_SUBAGENT_DEPTH",
] as const;

type TouchedEnv = (typeof TOUCHED_ENV)[number];

const OUTCOMES = ["completed", "failed", "cancelled", "help-request"] as const;

type Outcome = CompletionRecord["outcome"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToken(value: unknown): value is SummaryToken {
  return value === "env-held" || value === "stub-ran";
}

function isOutcome(value: unknown): value is Exclude<Outcome, null> {
  return typeof value === "string" && (OUTCOMES as readonly string[]).includes(value);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function captureEnv(): Record<TouchedEnv, string | undefined> {
  return {
    REX_BLOCK: process.env.REX_BLOCK,
    PATH: process.env.PATH,
    PI_BIN: process.env.PI_BIN,
    PI_REX_AGENT_DEPTH: process.env.PI_REX_AGENT_DEPTH,
    PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH,
  };
}

function restoreEnv(saved: Record<TouchedEnv, string | undefined>): void {
  for (const key of TOUCHED_ENV) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function applyLaunchEnv(kind: SmokeKind, dir: string, stubPath: string): void {
  delete process.env.PI_REX_AGENT_DEPTH;
  delete process.env.PI_SUBAGENT_DEPTH;
  if (kind === "env") {
    process.env.PI_BIN = stubPath;
    return;
  }
  delete process.env.PI_BIN;
  const current = process.env.PATH;
  process.env.PATH = current ? `${dir}${delimiter}${current}` : dir;
}

function renderStub(): string {
  const held = [
    `[[ -z "\${${STALE_KEY}+x}" ]]`,
    `[[ "$${WITNESS_OUTSIDE_PI_REX_AGENT_PREFIX}" == "${WITNESS_VALUE}" ]]`,
    `[[ "$${AUTO_EXIT_KEY}" == "1" ]]`,
    ...ALWAYS_EXPORTED.map((key) => `[[ -n "$${key}" ]]`),
  ].join(" && ");

  return `#!/bin/bash
session=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--session" ]]; then
    session="$arg"
  fi
  prev="$arg"
done
if [[ -z "$session" ]]; then
  exit 0
fi
{
  for key in \${!PI_REX_AGENT_@}; do
    printf '%s=%s\\n' "$key" "\${!key}"
  done
  if [[ -n "\${${WITNESS_OUTSIDE_PI_REX_AGENT_PREFIX}+x}" ]]; then
    printf '%s=%s\\n' "${WITNESS_OUTSIDE_PI_REX_AGENT_PREFIX}" "$${WITNESS_OUTSIDE_PI_REX_AGENT_PREFIX}"
  fi
  printf 'stub=1\\n'
} > "\${session}.smoke"
token="stub-ran"
if ${held}; then
  token="env-held"
fi
tmp="\${session}.exit.tmp-$$"
printf '%s' "{\\"type\\":\\"done\\",\\"summary\\":\\"\${token}\\"}" > "$tmp"
mv "$tmp" "\${session}.exit"
exit 0
`;
}

function writeStub(dir: string): string {
  const stubPath = join(dir, "pi");
  writeFileSync(stubPath, renderStub(), { encoding: "utf8" });
  chmodSync(stubPath, 0o755);
  return stubPath;
}

// The bash wrap exists because the block schema has no env field.
function wrapBlockCommand(scriptPath: string): string[] {
  const script = `export ${STALE_KEY}=${STALE_VALUE}\nexport ${WITNESS_OUTSIDE_PI_REX_AGENT_PREFIX}=${WITNESS_VALUE}\nexec /bin/bash "$1"`;
  return ["/bin/bash", "-c", script, "phase0-stale", scriptPath];
}

function rewriteBlockCommands(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length === 2 && value[0] === "/bin/bash" && typeof value[1] === "string") {
      return wrapBlockCommand(value[1]);
    }
    return value.map((entry) => rewriteBlockCommands(entry));
  }
  if (!isRecord(value)) return value;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    next[key] = rewriteBlockCommands(entry);
  }
  return next;
}

function patchStaleWrap(client: RexClient): void {
  const original = client.apiCall.bind(client);
  client.apiCall = ((sessionId, method, args = {}, options) => {
    const rewritten = rewriteBlockCommands(args);
    const payload = isRecord(rewritten) ? rewritten : args;
    return original(sessionId, method, payload, options);
  }) as typeof client.apiCall;
}

function parseSmokeFile(text: string): { seen: Record<string, string>; stubRan: boolean } {
  const seen: Record<string, string> = {};
  let stubRan = false;
  for (const line of text.split(/\r?\n/)) {
    if (line === "stub=1") {
      stubRan = true;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (key.startsWith("PI_REX_AGENT_") || key === WITNESS_OUTSIDE_PI_REX_AGENT_PREFIX) {
      seen[key] = value;
    }
  }
  return { seen, stubRan };
}

function readSmoke(sessionFile: string): { seen: Record<string, string>; stubRan: boolean } {
  const smokePath = `${sessionFile}.smoke`;
  if (!existsSync(smokePath)) return { seen: {}, stubRan: false };
  return parseSmokeFile(readFileSync(smokePath, "utf8"));
}

function parseResultMessage(message: unknown): {
  delivered: boolean;
  token: SummaryToken | null;
  runId: string | null;
  sessionFile: string | null;
  outcome: Outcome;
} {
  if (!isRecord(message) || message.customType !== "rex_agent_result") {
    return { delivered: false, token: null, runId: null, sessionFile: null, outcome: null };
  }
  const details = isRecord(message.details) ? message.details : {};
  const id = details.id;
  const sessionFile = details.sessionFile;
  return {
    delivered: true,
    token: isToken(details.summary) ? details.summary : null,
    runId: typeof id === "string" && id.length > 0 ? id : null,
    sessionFile: typeof sessionFile === "string" && sessionFile.length > 0 ? sessionFile : null,
    outcome: isOutcome(details.outcome) ? details.outcome : null,
  };
}

function findResult(messages: readonly unknown[]): unknown | undefined {
  return messages.find((message) => isRecord(message) && message.customType === "rex_agent_result");
}

async function waitForResult(messages: readonly unknown[], controller: AbortController | undefined): Promise<unknown | undefined> {
  const deadline = Date.now() + LAUNCH_DEADLINE_MS;
  while (Date.now() < deadline) {
    const message = findResult(messages);
    if (message) return message;
    await delay(50);
  }
  controller?.abort();
  return findResult(messages);
}

export async function observeLaunch(kind: "env"): Promise<Extract<SmokeObservation, { kind: "env" }>>;
export async function observeLaunch(kind: "path"): Promise<Extract<SmokeObservation, { kind: "path" }>>;
export async function observeLaunch(kind: SmokeKind): Promise<SmokeObservation> {
  const dir = mkdtempSync(join(tmpdir(), "rex-phase0-"));
  const saved = captureEnv();
  const client = new RexClient();
  let sessionId: string | undefined;
  let controller: AbortController | undefined;

  try {
    const stubPath = writeStub(dir);
    const created = await client.apiCall<{
      session_id: string;
      initial_windows?: Array<{ window_id: string; block_ids: string[] }>;
    }>(undefined, "session.create", {
      label: "pi-rex-agents-test",
      initial_windows: [
        {
          window_label: "main",
          layout: {
            block: {
              flavor: "com.superlogical.terminal.shell",
              label: "parent-sim",
              options: { cwd: dir },
            },
          },
        },
      ],
    });

    sessionId = created.session_id;
    const parentBlockId = created.initial_windows?.[0]?.block_ids?.[0];
    if (!sessionId || !parentBlockId) {
      throw new Error("session.create returned no session or parent block");
    }
    process.env.REX_BLOCK = parentBlockId;

    const windows = globalThis as Record<symbol, Map<string, unknown> | undefined>;
    windows[Symbol.for("pi-rex-agents:agents-windows")]?.clear();

    if (kind === "env") patchStaleWrap(client);
    applyLaunchEnv(kind, dir, stubPath);

    const messages: unknown[] = [];
    const api = {
      getThinkingLevel: () => "off",
      sendMessage(message: unknown) {
        messages.push(message);
      },
    } as ExtensionAPI;
    const ctx = {
      cwd: dir,
      model: { provider: "test", id: "stub" },
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => join(dir, "parent.jsonl"),
        getSessionId: () => "phase0-parent",
      },
    } as ExtensionContext;

    const runtime: SubagentRuntimeState = {
      runningSubagents: new Map(),
      heldDeliveries: [],
      eventWatchers: new Map(),
      liveApi: api,
      liveCtx: ctx,
    };

    const defaults = defaultRexAgentsConfig();
    const launched = await launchSubagent(
      {
        runtime,
        config: {
          ...defaults,
          outcomeLedger: false,
          rex: { ...defaults.rex, useEventStream: false },
          supervision: { ...defaults.supervision, pollIntervalMs: 200 },
        },
        surface: new RexSurfaceProvider({ client, allowOutsideRex: false }),
        childEntryPath: DEFAULT_CHILD_ENTRY_PATH,
        agentDir: dir,
      },
      ctx,
      api,
      {
        name: kind === "env" ? "phase0-env" : "phase0-path",
        task: "phase0",
        closeOnDone: false,
        ...(kind === "env" ? { agent: "scout" } : {}),
      },
    );

    controller = runtime.runningSubagents.get(launched.id)?.abortController;
    const message = await waitForResult(messages, controller);
    const parsed = parseResultMessage(message);
    const sessionFile = parsed.sessionFile ?? launched.sessionFile;
    const smoke = readSmoke(sessionFile);
    const completion: CompletionRecord = {
      delivered: parsed.delivered,
      token: parsed.token,
      runId: parsed.runId,
      sessionFile,
      outcome: parsed.outcome,
      sidecarDeleted: parsed.delivered && !existsSync(getExitSidecarPath(sessionFile)),
    };

    if (kind === "env") {
      return { kind: "env", env: { seen: smoke.seen }, completion };
    }
    if (kind === "path") {
      return { kind: "path", path: { stubRan: smoke.stubRan }, completion };
    }
    const unreachable: never = kind;
    throw new Error(`unknown launch kind ${String(unreachable)}`);
  } finally {
    controller?.abort();
    restoreEnv(saved);
    if (sessionId) await client.killSession(sessionId);
    rmSync(dir, { recursive: true, force: true });
  }
}
