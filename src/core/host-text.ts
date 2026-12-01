export const REPORT_DELIMITER = /<(\/?rex_agent_report)/gi;
const REPORT_DELIMITER_TEST = /<\/?rex_agent_report/i;
const UNSAFE_HOST_CHAR = /[\p{Cc}\u2028\u2029\p{Bidi_Control}]/gu;
const UNSAFE_HOST_CHAR_TEST = /[\p{Cc}\u2028\u2029\p{Bidi_Control}]/u;
const SHELL_SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

export const HOST_VALUE_CHARS = 200;
export const HOST_PATH_CHARS = 1_000;
export const HOST_RESULT_CHARS = 16_000;

function escapeChar(char: string): string {
  return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

export function shellQuote(value: string): string {
  if (value.length === 0) return "''";
  if (SHELL_SAFE_WORD.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function abbreviateMiddle(value: string, maxChars: number, marker = " [... abbreviated ...] "): string {
  if (value.length <= maxChars) return value;
  const keep = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return value.slice(0, head) + marker + (tail > 0 ? value.slice(value.length - tail) : "");
}

export function encodeHostValue(value: string, maxChars: number = HOST_VALUE_CHARS): string {
  const escaped = JSON.stringify(value)
    .slice(1, -1)
    .replace(UNSAFE_HOST_CHAR, escapeChar)
    .replace(REPORT_DELIMITER, "&lt;$1");
  return abbreviateMiddle(escaped, maxChars);
}

export function oneLine(value: string): string {
  return value.replace(UNSAFE_HOST_CHAR, escapeChar).replace(/\s+/g, " ").trim();
}

export function sanitizeReportBody(body: string, maxChars: number = HOST_RESULT_CHARS): string {
  const neutralized = body.replace(REPORT_DELIMITER, "&lt;$1");
  if (neutralized.length <= maxChars) return neutralized;
  const omitted = neutralized.length - maxChars;
  return `${neutralized.slice(0, maxChars)}\n\n[... truncated ${omitted} characters; full transcript remains in child session ...]`;
}

export function shellArgument(value: string): string | undefined {
  if (SHELL_SAFE_WORD.test(value)) return value;
  if (!value || UNSAFE_HOST_CHAR_TEST.test(value) || REPORT_DELIMITER_TEST.test(value)) {
    return undefined;
  }
  return shellQuote(value);
}

export function slugifyName(value: string, fallback = "agent"): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || fallback;
}
