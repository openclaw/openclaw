import { resolveToolsBySender } from "openclaw/plugin-sdk/channel-policy";
import type {
  GroupToolPolicyBySenderConfig,
  GroupToolPolicyConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { asObjectRecord } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { normalizeTrimmedStringList } from "openclaw/plugin-sdk/string-coerce-runtime";
import { faceTimeSenderId } from "./call-events.js";

type SenderPolicyRepair = {
  policies: Record<string, unknown>;
  key: string;
  policy: GroupToolPolicyConfig;
  path: string;
};

/** Doctor materializes the former bare-handle policy before runtime uses canonical identities. */
export function collectFaceTimeSenderPolicyRepairs(raw: unknown): SenderPolicyRepair[] {
  const cfg = asObjectRecord(raw);
  const entries = asObjectRecord(asObjectRecord(cfg?.plugins)?.entries);
  const faceTime = asObjectRecord(asObjectRecord(entries?.facetime)?.config);
  const callers = faceTime?.allowedCallers ?? faceTime?.ownerHandles ?? faceTime?.whitelistHandles;
  if (!Array.isArray(callers)) {
    return [];
  }
  const senderIds = new Set(normalizeTrimmedStringList(callers).map(faceTimeSenderId));
  senderIds.delete("facetime:");
  const scopes = [{ tools: cfg?.tools, path: "tools" }];
  const agents = asObjectRecord(cfg?.agents);
  for (const [id, agent] of Object.entries(asObjectRecord(agents?.entries) ?? {})) {
    scopes.push({ tools: asObjectRecord(agent)?.tools, path: `agents.entries.${id}.tools` });
  }
  const repairs: SenderPolicyRepair[] = [];
  for (const { tools, path } of scopes) {
    const policies = asObjectRecord(asObjectRecord(tools)?.toolsBySender);
    if (!policies) {
      continue;
    }
    // Ignore fallback/mutable selectors and retired untyped keys. Core Doctor owns those keys;
    // the existing policy resolver owns normalization, specificity, and collision precedence.
    const exact: GroupToolPolicyBySenderConfig = {};
    for (const [key, value] of Object.entries(policies)) {
      const policy = asObjectRecord(value);
      if (/^(id|channel):/i.test(key.trim()) && policy) {
        exact[key] = policy;
      }
    }
    for (const senderId of senderIds) {
      const lookup = (id: string) =>
        resolveToolsBySender({ toolsBySender: exact, messageProvider: "voice", senderId: id });
      // An explicit canonical policy is the operator's current decision, including an empty one.
      if (lookup(senderId)) {
        continue;
      }
      const policy = lookup(senderId.slice("facetime:".length));
      if (policy) {
        repairs.push({ policies, key: `channel:voice:${senderId}`, policy, path });
      }
    }
  }
  return repairs;
}
