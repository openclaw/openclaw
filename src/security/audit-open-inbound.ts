import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { AgentSelectionRequiredError } from "../agents/agent-scope-config.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import {
  resolveChannelDmPolicy,
  type ChannelDmAllowFromMode,
} from "../channels/plugins/dm-access.js";
import { listRouteBindings } from "../config/bindings.js";
import { mergeAccountConfig } from "../config/channel-account-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginPackageChannel } from "../plugins/manifest.js";
import {
  listExactDirectMessageBindingPeerIds,
  resolveAgentRoute,
  type ResolveAgentRouteInput,
} from "../routing/resolve-route.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";

/** Resolve configured open scopes once, using the selected channel metadata's DM precedence. */
export function listConfiguredOpenInboundPolicyPaths(
  cfg: OpenClawConfig,
  channels: readonly PluginPackageChannel[] = [],
): string[] {
  const modes = new Map<string, ChannelDmAllowFromMode>();
  for (const channel of channels) {
    const mode = channel.doctorCapabilities?.dmAllowFromMode;
    if (mode && channel.id) {
      for (const id of [channel.id, ...(channel.aliases ?? [])]) {
        modes.set(id, mode);
      }
    }
  }
  const paths: string[] = [];
  const visit = (value: unknown, scope: string, mode: ChannelDmAllowFromMode) => {
    const record = asNullableRecord(value);
    if (!record) {
      return;
    }
    if (record.groupPolicy === "open") {
      paths.push(`${scope}.groupPolicy`);
    }
    if (resolveChannelDmPolicy({ account: record, mode }) === "open") {
      const nestedWins =
        mode === "nestedOnly"
          ? asNullableRecord(record.dm)?.policy != null
          : record.dmPolicy == null;
      paths.push(`${scope}.${nestedWins ? "dm.policy" : "dmPolicy"}`);
    }
    for (const [key, nested] of Object.entries(record)) {
      visit(nested, `${scope}.${key}`, mode);
    }
  };
  for (const [id, channel] of Object.entries(cfg.channels ?? {})) {
    if (id !== "modelByChannel" && id !== "tools") {
      visit(channel, `channels.${id}`, modes.get(id) ?? "topOnly");
    }
  }
  return paths.toSorted();
}

/** Project open account policies through runtime routing, without reading stored sessions. */
export function listConfiguredOpenInboundAgentRoutes(
  cfg: OpenClawConfig,
  channels: readonly PluginPackageChannel[] = [],
): Map<string, Set<string>> {
  const byAgent = new Map<string, Set<string>>();
  const bindings = listRouteBindings(cfg);
  const usedIds = new Set(
    bindings.flatMap(({ match }) => [match.peer?.id, match.guildId, match.teamId]),
  );
  let unmatched = "openclaw-audit-unmatched";
  while (usedIds.has(unmatched)) {
    unmatched += "-next";
  }
  for (const [channel, value] of Object.entries(cfg.channels ?? {})) {
    const section = asNullableRecord(value);
    if (
      !section ||
      section.enabled === false ||
      channel === "tools" ||
      channel === "modelByChannel"
    ) {
      continue;
    }
    const accounts = asNullableRecord(section.accounts);
    const accountEntries =
      accounts && Object.keys(accounts).length > 0
        ? Object.entries(accounts)
        : ([[DEFAULT_ACCOUNT_ID, {}]] as const);
    for (const [accountId, account] of accountEntries) {
      const effective = mergeAccountConfig({
        channelConfig: section,
        accountConfig: asNullableRecord(account) ?? undefined,
        nestedObjectKeys: ["dm"],
      });
      if (effective.enabled === false) {
        continue;
      }
      const prefix = `channels.${channel}`;
      const paths = listConfiguredOpenInboundPolicyPaths(
        { channels: { [channel]: effective } },
        channels,
      );
      if (paths.length === 0) {
        continue;
      }
      const probes: Array<
        Pick<ResolveAgentRouteInput, "peer" | "guildId" | "teamId" | "memberRoleIds">
      > = [
        ...[unmatched, ...listExactDirectMessageBindingPeerIds({ cfg, channel, accountId })].map(
          (id) => ({ peer: { kind: "direct" as const, id } }),
        ),
        { peer: { kind: "group", id: unmatched } },
        { peer: { kind: "channel", id: unmatched } },
      ];
      for (const { match } of bindings) {
        if (match.channel !== channel || match.peer?.kind === "direct") {
          continue;
        }
        for (const roles of match.roles?.map((role) => [role]) ?? [[]]) {
          probes.push({
            peer: {
              kind: match.peer?.kind ?? "group",
              id: match.peer?.id && match.peer.id !== "*" ? match.peer.id : unmatched,
            },
            guildId: match.guildId,
            teamId: match.teamId,
            memberRoleIds: roles,
          });
        }
      }
      for (const probe of probes) {
        const openPaths = paths.filter((policyPath) =>
          probe.peer?.kind === "direct"
            ? !policyPath.endsWith(".groupPolicy")
            : policyPath.endsWith(".groupPolicy"),
        );
        if (openPaths.length === 0) {
          continue;
        }
        try {
          const route = resolveAgentRoute({ cfg, channel, accountId, ...probe });
          if (
            resolvePreparedSandboxRuntimeStatus({
              cfg,
              agentId: route.agentId,
              sessionKey: route.sessionKey,
              preparedSessionEntry: null,
            }).sandboxed
          ) {
            continue;
          }
          const agentPaths = byAgent.get(route.agentId) ?? new Set<string>();
          for (const policyPath of openPaths) {
            agentPaths.add(
              accounts
                ? `${prefix}.accounts.${accountId}${policyPath.slice(prefix.length)}`
                : policyPath,
            );
          }
          byAgent.set(route.agentId, agentPaths);
        } catch (error) {
          if (!(error instanceof AgentSelectionRequiredError)) {
            throw error;
          }
        }
      }
    }
  }
  return byAgent;
}
