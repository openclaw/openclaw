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

export function resolveTelegramSenderGroup(
  accessGroups: OpenClawConfig["accessGroups"],
  entry: unknown,
) {
  const name = typeof entry === "string" ? parseAccessGroupAllowFromEntry(entry) : null;
  const group =
    name && accessGroups && Object.hasOwn(accessGroups, name) ? accessGroups[name] : undefined;
  if (!name || group?.type !== "message.senders") {
    return null;
  }
  const members = (["*", "telegram"] as const).flatMap((key) => {
    const values = group.members?.[key];
    return Array.isArray(values)
      ? values
          .filter((value) => typeof value === "string")
          .map((value) => ({ key, value: value.trim() }))
      : [];
  });
  if (members.length === 0) {
    return null;
  }
  const limitsSenders =
    members.some(({ value }) => value !== "") && !members.some(({ value }) => value === "*");
  return { name, members, limitsSenders };
}
