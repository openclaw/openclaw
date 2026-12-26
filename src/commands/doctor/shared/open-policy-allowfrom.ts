import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeForLog } from "../../../../packages/terminal-core/src/ansi.js";
import {
  ensureOpenDmPolicyAllowFromWildcard,
  readTextDmAllowFrom,
  resolveChannelDmAccess,
} from "../../../channels/plugins/dm-access.js";
import { mergeAccountConfig } from "../../../config/channel-account-config.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { getDoctorChannelCapabilities } from "../channel-capabilities.js";
import { iterateDoctorChannelAccounts } from "./allowlist.js";

export function collectOpenPolicyAllowFromWarnings(params: {
  changes: string[];
  doctorFixCommand: string;
}): string[] {
  if (params.changes.length === 0) {
    return [];
  }
  return [
    ...params.changes.map((line) => sanitizeForLog(line)),
    `- Run "${params.doctorFixCommand}" to add missing allowFrom wildcards.`,
  ];
}

type Entry = Record<string, unknown>;
type AccountEntry = { account: Entry; parent?: Entry };

export function resolveDoctorDmAccess(channelName: string, { account, parent }: AccountEntry) {
  const effective = mergeAccountConfig({
    channelConfig: parent,
    accountConfig: account,
    preserveRootAllowFrom: true,
  });
  const mode = getDoctorChannelCapabilities(channelName).dmAllowFromMode;
  const own = channelName === "telegram" ? effective : account;
  return resolveChannelDmAccess({ account: own, parent, mode });
}

export function hasRestrictedOpenDm(channelName: string, entry: AccountEntry): boolean {
  const doctor = getDoctorChannelCapabilities(channelName);
  const { dmPolicy, allowFrom: list = [] } = resolveDoctorDmAccess(channelName, entry);
  const limited = list.length > 0 && !list.some((value) => String(value).trim() === "*");
  return limited && dmPolicy === "open" && doctor.openDmRequiresAllowFromWildcard !== false;
}

export function maybeRepairOpenPolicyAllowFrom(cfg: OpenClawConfig): {
  config: OpenClawConfig;
  changes: string[];
  warnings?: string[];
} {
  const channels = cfg.channels;
  if (!channels || typeof channels !== "object") {
    return { config: cfg, changes: [] };
  }

  const next = structuredClone(cfg);
  const changes: string[] = [];
  const warnings: string[] = [];

  const nextChannels = next.channels as Record<string, Record<string, unknown>>;
  for (const [channelName, channelConfig] of Object.entries(nextChannels)) {
    if (!channelConfig || typeof channelConfig !== "object") {
      continue;
    }

    const capabilities = getDoctorChannelCapabilities(channelName);
    if (capabilities.openDmRequiresAllowFromWildcard === false || capabilities.dmAllowFromKey) {
      continue;
    }
    for (const { account, parent, prefix } of iterateDoctorChannelAccounts(
      channelConfig,
      `channels.${channelName}`,
    )) {
      const textEntry = readTextDmAllowFrom({
        account,
        parent,
        mode: capabilities.dmAllowFromMode,
      });
      if (textEntry !== undefined && textEntry !== "*") {
        continue;
      }
      if (hasRestrictedOpenDm(channelName, { account, parent })) {
        const policyKey = capabilities.dmAllowFromMode === "nestedOnly" ? "dm.policy" : "dmPolicy";
        const rootNote =
          parent && channelName === "telegram"
            ? ' While channels.telegram.allowFrom names senders, an account\'s own "*" is ignored; that list then has to be ["*"] too, which also affects other accounts.'
            : "";
        const rolesNote = account.dmAllowRoles
          ? ` Linked users with a role in ${prefix}.dmAllowRoles can then DM too.`
          : "";
        const text = `- ${prefix}.${policyKey} is "open" without a plain "*" in its effective allowFrom list. Doctor left this unchanged. To let everyone DM, add "*" to that list (accounts can inherit it from channels.${channelName}); this may also widen group access.${rootNote} To keep using the list, set ${prefix}.${policyKey} to "allowlist".${rolesNote}`;
        const dm = { ...asNullableRecord(parent?.dm), ...asNullableRecord(account.dm) };
        const disabled = [channelConfig, account, dm].some((scope) => scope.enabled === false);
        warnings.push(...(disabled ? [] : [sanitizeForLog(text)]));
        continue;
      }
      ensureOpenDmPolicyAllowFromWildcard({
        entry: account,
        mode: capabilities.dmAllowFromMode,
        pathPrefix: prefix,
        changes,
      });
    }
  }

  return {
    config: changes.length > 0 ? next : cfg,
    changes,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
