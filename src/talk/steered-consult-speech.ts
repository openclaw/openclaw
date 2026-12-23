import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

const RETENTION_MS = 10 * 60_000;

type Entry<T> = { value: T; timer: ReturnType<typeof setTimeout> };

const repliesByConsultRun = new Map<string, Entry<{ activeRunId: string; text: string }>>();
const spokenByRelayRun = new Map<string, Entry<string[]>>();

function retain<T>(map: Map<string, Entry<T>>, key: string, value: T): void {
  const previous = map.get(key);
  if (previous) {
    clearTimeout(previous.timer);
  }
  const timer = setTimeout(() => map.delete(key), RETENTION_MS);
  timer.unref?.();
  map.set(key, { value, timer });
}

function take<T>(map: Map<string, Entry<T>>, key: string): T | undefined {
  const entry = map.get(key);
  if (entry) {
    map.delete(key);
    clearTimeout(entry.timer);
  }
  return entry?.value;
}

export function rememberSteeredConsultReply(
  consultRunId: string,
  activeRunId: string,
  text: string,
): void {
  retain(repliesByConsultRun, consultRunId, { activeRunId, text });
}

export function acceptSteeredConsultReply(relaySessionId: string, consultRunId: string): void {
  const reply = take(repliesByConsultRun, consultRunId);
  if (reply) {
    const key = `${relaySessionId}\0${reply.activeRunId}`;
    retain(spokenByRelayRun, key, [...(spokenByRelayRun.get(key)?.value ?? []), reply.text]);
  }
}

export function removeSpokenSteeredReplies(
  relaySessionId: string,
  activeRunId: string,
  result: unknown,
): { result: unknown; allSpoken: boolean } | undefined {
  const key = `${relaySessionId}\0${activeRunId}`;
  const field = readResultTextField(result);
  if (!field || !spokenByRelayRun.has(key)) {
    return undefined;
  }
  const spoken = take(spokenByRelayRun, key) ?? [];
  const normalize = (paragraph: string) => paragraph.replace(/\s+/g, " ").trim();
  const split = (value: string) => value.split(/\n\s*\n/).filter((part) => normalize(part));
  const remaining = split(field.text);
  const before = remaining.length;
  for (const paragraphs of spoken.map((text) => split(text).map(normalize))) {
    const start = remaining.findIndex((_, index) =>
      paragraphs.every(
        (paragraph, offset) => normalize(remaining[index + offset] ?? "") === paragraph,
      ),
    );
    if (paragraphs.length > 0 && start >= 0) {
      remaining.splice(start, paragraphs.length);
    }
  }
  if (remaining.length === before) {
    return undefined;
  }
  const text = remaining.join("\n\n");
  return { result: field.replace(text), allSpoken: !text };
}

function readResultTextField(
  result: unknown,
): { text: string; replace: (text: string) => unknown } | undefined {
  if (typeof result === "string") {
    return { text: result, replace: (text) => text };
  }
  const record = asOptionalRecord(result);
  for (const name of ["result", "text"] as const) {
    const value = record?.[name];
    if (typeof value === "string") {
      return { text: value, replace: (text) => ({ ...record, [name]: text }) };
    }
  }
  return undefined;
}
