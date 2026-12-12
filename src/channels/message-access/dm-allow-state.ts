/** Merges configured and persisted allowFrom entries for channel security audit. */
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { AccessGroupConfig } from "../../config/types.access-groups.js";
import { isPlainObject } from "../../infra/plain-object.js";
import { parseAccessGroupAllowFromEntry } from "../allow-from.js";
import type { ChannelId } from "../plugins/types.public.js";
import {
  meetsIdentifierAuthentication,
  minimumIdentifierAuthenticationFrom,
  type IdentifierAuthentication,
} from "./identifier-authentication.js";
import { readChannelIngressStoreAllowFromForDmPolicy } from "./store-allow-from.js";

export async function resolveDmAllowAuditState(params: {
  provider: ChannelId;
  accountId: string;
  allowFrom?: Array<string | number> | null;
  dmPolicy?: string | null;
  normalizeEntry?: (raw: string) => string;
  accessGroups?: Record<string, AccessGroupConfig>;
  classifyEntryAuthentication?: (raw: string) => IdentifierAuthentication | undefined;
  nameMatchingEnabled?: boolean;
}) {
  const configAllowFrom = normalizeStringEntries(
    Array.isArray(params.allowFrom) ? params.allowFrom : undefined,
  );
  const hasWildcard = configAllowFrom.includes("*");
  const storeAllowFrom = await readChannelIngressStoreAllowFromForDmPolicy({
    provider: params.provider,
    accountId: params.accountId,
    dmPolicy: params.dmPolicy,
  });
  const normalizeEntry = params.normalizeEntry ?? ((value: string) => value);
  const expandGroups = () => {
    const { accessGroups, provider, classifyEntryAuthentication, nameMatchingEnabled } = params;
    if (accessGroups != null && !isPlainObject(accessGroups)) {
      return configAllowFrom;
    }
    const expanded: Array<string | string[]> = [];
    for (const entry of configAllowFrom) {
      const name = parseAccessGroupAllowFromEntry(entry);
      if (!name) {
        expanded.push(entry);
        continue;
      }
      const group = accessGroups?.[name];
      if (!group) {
        continue;
      }
      const memberMap = isPlainObject(group) && group.type === "message.senders" && group.members;
      if (!Object.hasOwn(accessGroups ?? {}, name) || !isPlainObject(memberMap)) {
        return configAllowFrom;
      }
      const lists = ["*", provider].map((key) => (key in memberMap ? memberMap[key] : []));
      const entries: unknown[] | null = lists.every(Array.isArray) ? lists.flat() : null;
      if (!entries?.every((item) => typeof item === "string" || typeof item === "number")) {
        return configAllowFrom;
      }
      const members = normalizeStringEntries(entries);
      if (members.some((value) => value === "*" || normalizeEntry(value).trim() === "*")) {
        return configAllowFrom;
      }
      expanded.push(members);
    }
    const minimum = minimumIdentifierAuthenticationFrom({
      mutableIdentifierMatching: nameMatchingEnabled ? "enabled" : "disabled",
    });
    return expanded.flatMap((entry) =>
      typeof entry === "string"
        ? [entry]
        : entry.filter((value) => {
            const authentication = classifyEntryAuthentication?.(value);
            return !authentication || meetsIdentifierAuthentication(authentication, minimum);
          }),
    );
  };
  const normalizedCfg = normalizeStringEntries(
    expandGroups()
      .filter((value) => value !== "*")
      .map((value) => normalizeEntry(value)),
  );
  const normalizedStore = normalizeStringEntries(
    storeAllowFrom.map((value) => normalizeEntry(value)),
  );
  const admittedPrincipals = Array.from(new Set([...normalizedCfg, ...normalizedStore]));
  return {
    hasWildcard,
    admittedPrincipals,
  };
}
