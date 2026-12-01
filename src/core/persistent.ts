import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type PersistentInboxCommand =
  | { seq: number; type: "task"; taskId: string; message: string; sentAt: number }
  | { seq: number; type: "stop"; sentAt: number };

export interface PersistentOutboxEvent {
  seq: number;
  taskId: string;
  type: "done" | "error" | "ping";
  summary?: string;
  errorMessage?: string;
  pingMessage?: string;
  ts: number;
}

export interface PersistentNoticeEvent {
  seq: number;
  message: string;
  ts: number;
}

export function getPersistentInboxPath(artifactDir: string, id: string): string {
  return join(artifactDir, `inbox-${id}.jsonl`);
}

export function getPersistentOutboxPath(artifactDir: string, id: string): string {
  return join(artifactDir, `outbox-${id}.jsonl`);
}

export function getPersistentNoticesPath(artifactDir: string, id: string): string {
  return join(artifactDir, `notices-${id}.jsonl`);
}

export function appendPersistentInbox(inboxPath: string, command: PersistentInboxCommand): void {
  mkdirSync(dirname(inboxPath), { recursive: true, mode: 0o700 });
  appendFileSync(inboxPath, `${JSON.stringify(command)}\n`, { mode: 0o600 });
}

export function appendPersistentOutbox(outboxPath: string, event: PersistentOutboxEvent): void {
  mkdirSync(dirname(outboxPath), { recursive: true, mode: 0o700 });
  appendFileSync(outboxPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

export function appendPersistentNotice(noticesPath: string, event: PersistentNoticeEvent): void {
  mkdirSync(dirname(noticesPath), { recursive: true, mode: 0o700 });
  appendFileSync(noticesPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

export function readJsonlSinceSeq<T extends { seq: number }>(filePath: string, lastSeq: number): T[] {
  if (!filePath || !existsSync(filePath)) return [];
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const items: T[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as T;
      if (typeof parsed?.seq === "number" && parsed.seq > lastSeq) {
        items.push(parsed);
      }
    } catch {
      // ignore partial line
    }
  }
  return items;
}

export function writePersistentStateMarker(path: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, path);
}

export class NoticeRateLimiter {
  readonly maxNotices: number;
  readonly minIntervalMs: number;
  private count = 0;
  private lastDeliveredAt = 0;

  constructor(maxNotices: number, minIntervalMs: number) {
    this.maxNotices = Math.max(0, maxNotices);
    this.minIntervalMs = Math.max(0, minIntervalMs);
  }

  tryConsume(now = Date.now()): { allowed: boolean; reason?: string; count: number } {
    if (this.count >= this.maxNotices) {
      return {
        allowed: false,
        reason: `Notice cap (${this.maxNotices}) reached for this persistent specialist.`,
        count: this.count,
      };
    }
    if (this.lastDeliveredAt > 0 && now - this.lastDeliveredAt < this.minIntervalMs) {
      return {
        allowed: false,
        reason: "Rate-limited persistent specialist notice.",
        count: this.count,
      };
    }
    this.count += 1;
    this.lastDeliveredAt = now;
    return { allowed: true, count: this.count };
  }

  get deliveredCount(): number {
    return this.count;
  }
}
