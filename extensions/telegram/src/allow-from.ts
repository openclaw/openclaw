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

export function resolveTelegramSenders(
  accessGroups: OpenClawConfig["accessGroups"],
  allowFrom: unknown,
) {
  const entries: string[] = [];
  const invalidEntries: string[] = [];
  let hasEntries = false;
  let hasWildcard = false;
  const add = (value: unknown, source = "") => {
    const entry = String(value).trim();
    const id = entry.replace(/^(telegram|tg):/i, "");
    hasEntries ||= entry !== "";
    if (entry === "*") {
      hasWildcard = true;
    } else if (isNumericTelegramSenderUserId(id)) {
      entries.push(id);
    } else if (entry) {
      invalidEntries.push(`${source}${entry}`);
    }
  };
  for (const entry of Array.isArray(allowFrom) ? allowFrom : []) {
    const name = parseAccessGroupAllowFromEntry(String(entry));
    const group = name ? accessGroups?.[name] : undefined;
    if (group?.type !== "message.senders") {
      add(entry);
      continue;
    }
    const members = ["*", "telegram"].flatMap((key) => {
      const ids: unknown = group.members?.[key];
      return Array.isArray(ids) ? ids.map((id) => ({ key, id: String(id).trim() })) : [];
    });
    for (const { key, id } of members) {
      add(id, `accessGroups.${name}.members.${key}: `);
    }
    const hasOnlyBlankMembers = members.length > 0 && members.every(({ id }) => !id);
    hasEntries = true;
    hasWildcard ||= hasOnlyBlankMembers;
  }
  return { entries, invalidEntries, hasEntries, hasWildcard };
}
