import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { SessionToolOverrides as ProtocolSessionToolOverrides } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";

export type SessionToolOverrides = SchemaContract<ProtocolSessionToolOverrides>;

export function normalizeMcpToolDenials(
  value?: Record<string, string[]>,
): Record<string, string[]> | undefined {
  const entries = Object.entries(value ?? {})
    .map(
      ([serverName, toolNames]) =>
        [
          serverName,
          [...new Set(toolNames)].toSorted((left, right) => left.localeCompare(right)),
        ] as const,
    )
    .filter(([, toolNames]) => toolNames.length > 0)
    .toSorted(([left], [right]) => left.localeCompare(right));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function normalizeSessionToolOverrides(
  raw: SessionToolOverrides | null | undefined,
): SessionToolOverrides | undefined {
  if (!raw) {
    return undefined;
  }
  const normalizeBooleanMap = (value: Record<string, boolean> | undefined) => {
    const entries = Object.entries(value ?? {}).toSorted(([left], [right]) =>
      left.localeCompare(right),
    );
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  };
  const mcpToolsDeny = normalizeMcpToolDenials(raw.mcpToolsDeny);
  const mcpServers = normalizeBooleanMap(raw.mcpServers);
  const skills = normalizeBooleanMap(raw.skills);
  const normalized: SessionToolOverrides = {
    ...(mcpServers ? { mcpServers } : {}),
    ...(mcpToolsDeny ? { mcpToolsDeny } : {}),
    ...(skills ? { skills } : {}),
    ...(raw.webSearch !== undefined ? { webSearch: raw.webSearch } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function sessionToolOverridesEqual(
  left: SessionToolOverrides | null | undefined,
  right: SessionToolOverrides | null | undefined,
): boolean {
  return (
    stableStringify(normalizeSessionToolOverrides(left)) ===
    stableStringify(normalizeSessionToolOverrides(right))
  );
}

function readOwn<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function intersectSessionToolOverrides(
  retained: SessionToolOverrides | undefined,
  current: SessionToolOverrides | undefined,
): SessionToolOverrides | undefined {
  const intersectMap = (left: Record<string, boolean> = {}, right: Record<string, boolean> = {}) =>
    Object.fromEntries(
      [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
        readOwn(left, key) === false || readOwn(right, key) === false
          ? [[key, false]]
          : readOwn(left, key) === true && readOwn(right, key) === true
            ? [[key, true]]
            : [],
      ),
    );
  const deniedServers = new Set([
    ...Object.keys(retained?.mcpToolsDeny ?? {}),
    ...Object.keys(current?.mcpToolsDeny ?? {}),
  ]);
  return normalizeSessionToolOverrides({
    mcpServers: intersectMap(retained?.mcpServers, current?.mcpServers),
    skills: intersectMap(retained?.skills, current?.skills),
    mcpToolsDeny: Object.fromEntries(
      [...deniedServers].map((server) => [
        server,
        [
          ...(readOwn(retained?.mcpToolsDeny, server) ?? []),
          ...(readOwn(current?.mcpToolsDeny, server) ?? []),
        ],
      ]),
    ),
    webSearch: retained?.webSearch === false || current?.webSearch === false ? false : undefined,
  });
}
