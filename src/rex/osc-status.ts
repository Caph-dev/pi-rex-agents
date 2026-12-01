import { closeSync, openSync, writeSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Osc7501State = "idle" | "working" | "done" | "blocked" | "error" | "clear";
export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface Osc7501Report {
  state: Osc7501State;
  id?: string;
  kind?: Osc7501BlockedKind;
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
}

const APP_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;
const ID_PATTERN = /^[A-Za-z0-9_.+-]{1,32}(\/[A-Za-z0-9_.+-]{1,32}){0,7}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const MAX_ID_BYTES = 128;
const MAX_TITLE_BYTES = 192;
const MAX_MSG_BYTES = 2048;
const MAX_SEQUENCE_BYTES = 4096;

/** Replace C0/C1 control characters with spaces and collapse whitespace into one line. */
export function sanitizeOscText(text: string, maxUtf8Bytes: number): string {
  const normalized = text.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (Buffer.byteLength(normalized, "utf8") <= maxUtf8Bytes) return normalized;

  let bytes = 0;
  let end = 0;
  for (const ch of normalized) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxUtf8Bytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return normalized.slice(0, end);
}

/** Normalize an arbitrary identifier into a valid OSC 7501 segment (`[A-Za-z0-9_.+-]{1,32}`). */
export function normalizeOscSegment(raw: string, fallback = "item"): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.+-]+/g, "-").replace(/^-+|-+$/g, "");
  const sliced = cleaned.slice(0, 32);
  return sliced || fallback;
}

/** Validate an OSC 7501 hierarchical record ID. */
export function isValidOscId(id: string): boolean {
  return Buffer.byteLength(id, "utf8") <= MAX_ID_BYTES && ID_PATTERN.test(id);
}

/**
 * Format an OSC 7501 Program Status Protocol escape sequence.
 * Spec: https://www.superlogical.com/rex/docs/build/program-status
 */
export function formatOsc7501(report: Osc7501Report): string {
  const pairs: string[] = [`state=${report.state}`];

  if (report.id !== undefined) {
    if (!isValidOscId(report.id)) {
      throw new Error(`Invalid OSC 7501 id: ${report.id}`);
    }
    pairs.push(`id=${report.id}`);
  }

  if (report.state !== "clear") {
    const app = report.app ?? "pi-rex-agents";
    if (APP_PATTERN.test(app)) {
      pairs.push(`app=${app}`);
    }
    if (report.state === "blocked" && report.kind) {
      pairs.push(`kind=${report.kind}`);
    }
    if (
      (report.state === "working" || report.state === "blocked") &&
      typeof report.progress === "number" &&
      Number.isFinite(report.progress)
    ) {
      const clamped = Math.max(0, Math.min(100, Math.round(report.progress)));
      pairs.push(`progress=${clamped}`);
    }
    if (report.title) {
      const title = sanitizeOscText(report.title, MAX_TITLE_BYTES);
      if (title) {
        pairs.push(`title=${Buffer.from(title, "utf8").toString("base64")}`);
      }
    }
    if (report.msg) {
      const msg = sanitizeOscText(report.msg, MAX_MSG_BYTES);
      if (msg) {
        pairs.push(`msg=${Buffer.from(msg, "utf8").toString("base64")}`);
      }
    }
  }

  let seq = `\x1b]7501;${pairs.join(":")}\x1b\\`;
  if (Buffer.byteLength(seq, "utf8") >= MAX_SEQUENCE_BYTES) {
    // Drop optional msg first if oversized; spec requires total < 4096 bytes.
    const withoutMsg = pairs.filter((pair) => !pair.startsWith("msg="));
    seq = `\x1b]7501;${withoutMsg.join(":")}\x1b\\`;
  }
  return seq;
}

export type OscWriter = (sequence: string) => void;

export function createTtyOscWriter(): OscWriter {
  return (sequence: string) => {
    try {
      const fd = openSync("/dev/tty", "w");
      try {
        writeSync(fd, sequence);
      } finally {
        closeSync(fd);
      }
    } catch {
      if (process.stdout.isTTY) {
        try {
          process.stdout.write(sequence);
        } catch {
          // ignore non-writable tty
        }
      }
    }
  };
}

export interface OscStatusOptions {
  enabled?: boolean;
  isRexEnv?: () => boolean;
  writer?: OscWriter;
  rootPrefix?: string;
  app?: string;
}

/**
 * Manages scoped child OSC 7501 records (`id=rex-agents/<childId>`) without
 * touching the root record owned by Pi 1.7.0's built-in ProgramStatusReporter.
 */
export class RexOscStatusTracker {
  private readonly enabled: boolean;
  private readonly isRexEnv: () => boolean;
  private readonly writer: OscWriter;
  private readonly rootPrefix: string;
  private readonly app: string;
  private readonly lastByRecord = new Map<string, string>();
  private tuiActive = false;

  constructor(options: OscStatusOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.isRexEnv = options.isRexEnv ?? (() => Boolean(process.env.REX_BLOCK));
    this.writer = options.writer ?? createTtyOscWriter();
    this.rootPrefix = normalizeOscSegment(options.rootPrefix ?? "rex-agents", "rex-agents");
    this.app = options.app ?? "pi-rex-agents";
  }

  private canEmit(): boolean {
    return this.enabled && this.tuiActive && this.isRexEnv();
  }

  setTuiActive(active: boolean): void {
    this.tuiActive = active;
  }

  childRecordId(childId: string): string {
    return `${this.rootPrefix}/${normalizeOscSegment(childId, "child")}`;
  }

  reportChild(
    childId: string,
    report: Omit<Osc7501Report, "id" | "app">,
  ): void {
    if (!this.canEmit()) return;
    const id = this.childRecordId(childId);
    const sequence = formatOsc7501({
      ...report,
      id,
      app: this.app,
    });
    if (this.lastByRecord.get(id) === sequence) return;
    this.lastByRecord.set(id, sequence);
    this.writer(sequence);
  }

  clearChild(childId: string): void {
    if (!this.canEmit()) return;
    const id = this.childRecordId(childId);
    if (!this.lastByRecord.has(id)) return;
    this.lastByRecord.delete(id);
    this.writer(formatOsc7501({ state: "clear", id }));
  }

  clearAll(): void {
    if (this.lastByRecord.size === 0) return;
    this.lastByRecord.clear();
    if (!this.canEmit()) return;
    this.writer(formatOsc7501({ state: "clear", id: this.rootPrefix }));
  }
}

export function attachRexOscStatusBridges(
  pi: ExtensionAPI,
  tracker: RexOscStatusTracker,
): void {
  const blockedLabels = new Map<string, string>();
  const activeBlocks = new Set<string>();

  const syncBlockedChildRecord = () => {
    if (activeBlocks.size === 0) {
      tracker.clearChild("ext-blocked");
      return;
    }
    const lastKey = [...activeBlocks].at(-1)!;
    const label = blockedLabels.get(lastKey) ?? "Waiting for user response";
    tracker.reportChild("ext-blocked", {
      state: "blocked",
      kind: "question",
      title: "Extension input",
      msg: label,
    });
  };

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    tracker.setTuiActive(ctx.mode === "tui");
  });

  pi.on("session_shutdown", (event) => {
    const reason = event.reason;
    const preserved =
      reason === "reload" || reason === "new" || reason === "resume" || reason === "fork";
    if (!preserved) {
      activeBlocks.clear();
      blockedLabels.clear();
      tracker.clearAll();
    }
    tracker.setTuiActive(false);
  });

  const handleBlockedEvent = (sourceKey: string, data: unknown) => {
    if (!data || typeof data !== "object") return;
    const record = data as { active?: unknown; label?: unknown; message?: unknown; id?: unknown };
    const key = typeof record.id === "string" && record.id ? `${sourceKey}:${record.id}` : sourceKey;
    if (record.active === true) {
      const msg =
        typeof record.label === "string"
          ? record.label
          : typeof record.message === "string"
            ? record.message
            : "Waiting for user response";
      blockedLabels.set(key, msg);
      activeBlocks.add(key);
      syncBlockedChildRecord();
    } else if (record.active === false) {
      activeBlocks.delete(key);
      blockedLabels.delete(key);
      syncBlockedChildRecord();
    }
  };

  pi.events.on("rex:blocked", (data) => handleBlockedEvent("rex", data));
  pi.events.on("herdr:blocked", (data) => handleBlockedEvent("herdr", data));
}
