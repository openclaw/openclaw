import { parseAccessGroupAllowFromEntry } from "openclaw/plugin-sdk/access-groups";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

export function normalizeTelegramAllowFromEntry(raw: unknown): string {
  const base = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : "";
  return base
    .trim()
    .replace(/^(telegram|tg):/i, "")
    .trim();
}

export function isNumericTelegramUserId(raw: string): boolean {
  return /^-?\d+$/.test(raw);
}

export function isNumericTelegramSenderUserId(raw: string): boolean {
  return /^\d+$/.test(raw);
}

function readEntries(value: unknown): string[] {
  const list: unknown[] = Array.isArray(value) ? value : [];
  return list.filter((v) => ["string", "number"].includes(typeof v)).map((v) => String(v).trim());
}

export function resolveTelegramSenders(
  accessGroups: OpenClawConfig["accessGroups"],
  allowFrom: unknown,
) {
  const entries: string[] = [];
  const invalidEntries: string[] = [];
  const list = readEntries(allowFrom);
  let hasWildcard = list.includes("*");
  const add = (entry: string, source = "") => {
    const id = entry.replace(/^(telegram|tg):/i, "");
    if (isNumericTelegramSenderUserId(id)) {
      entries.push(id);
    } else if (entry && entry !== "*") {
      invalidEntries.push(`${source}${entry}`);
    }
  };
  for (const entry of list) {
    const name = parseAccessGroupAllowFromEntry(entry);
    const group = name ? accessGroups?.[name] : undefined;
    if (group?.type !== "message.senders") {
      add(entry);
      continue;
    }
    const members = ["*", "telegram"].flatMap((key) =>
      readEntries(group.members?.[key]).map((id) => ({ key, id })),
    );
    for (const { key, id } of members) {
      add(id, `accessGroups.${name}.members.${key}: `);
    }
    const hasOnlyBlankMembers = members.length > 0 && members.every(({ id }) => !id);
    hasWildcard ||= hasOnlyBlankMembers || members.some(({ id }) => id === "*");
  }
  return { entries, invalidEntries, hasEntries: list.some(Boolean), hasWildcard };
}
