import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { AgentSelectionRequiredError } from "../agents/agent-scope-config.js";
import { resolveChannelAccount, resolvePluginDmPolicy } from "../channels/account-resolution.js";
import {
  hasConfiguredUnavailableCredentialStatus,
  hasResolvedCredentialValue,
} from "../channels/account-snapshot-fields.js";
import {
  isDynamicAccessGroupSupportedForChannel,
  parseAccessGroupAllowFromEntry,
} from "../channels/allow-from.js";
import { resolveDmAllowAuditState } from "../channels/message-access/dm-allow-state.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import { inspectReadOnlyChannelAccount } from "../channels/read-only-account-inspect.js";
import { isDangerousNameMatchingEnabled } from "../config/dangerous-name-matching.js";
import { canonicalizeMainSessionAlias } from "../config/sessions/main-session.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseToolsBySenderTypedKey } from "../config/types.tools.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  listExactDirectMessageBindingPeerIds,
  resolveAgentRoute,
  type ResolvedAgentRoute,
} from "../routing/resolve-route.js";
import { parseSessionDeliveryRoute, resolveLinkedDirectPeerId } from "../routing/session-key.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import type { SecurityAuditFinding } from "./audit.types.js";

type DmPrincipalRoute = {
  accountKey: string;
  logicalPrincipalKey: string;
  bucketKey: string;
};

function sanitizeAuditText(value: string): string {
  return value.replace(/\p{Cc}+/gu, " ").trim();
}

function formatAccessGroupList(entries: string[]): string {
  const more = entries.length > 5 ? ` (+${entries.length - 5} more)` : "";
  return `${entries.slice(0, 5).join(", ")}${more}`;
}

/** Finds toolsBySender keys that only match mutable sender attributes. */
function* mutableToolsBySenderKeys(
  value: unknown,
  path: string,
  isAccountRoot = true,
): Generator<{ path: string; key: string }> {
  const record = asNullableRecord(value);
  if (!record) {
    return;
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === "toolsBySender") {
      const policies = asNullableRecord(child);
      for (const senderKey of Object.keys(policies ?? {})) {
        const typed = parseToolsBySenderTypedKey(senderKey);
        if (typed?.type === "name" || typed?.type === "username") {
          yield { path: `${path}.toolsBySender`, key: typed.type };
        }
      }
      continue;
    }
    // Top-level `accounts` maps are audited separately per account; nested
    // room/channel entries literally named "accounts" (e.g. channels.slack.channels.accounts)
    // are normal policy scopes and must still be traversed.
    if (isAccountRoot && key === "accounts") {
      continue;
    }
    yield* mutableToolsBySenderKeys(child, `${path}.${key}`, false);
  }
}

function hasExplicitProviderAccountConfig(
  cfg: OpenClawConfig,
  provider: string,
  accountId: string,
): boolean {
  const channel = cfg.channels?.[provider];
  if (!channel || typeof channel !== "object") {
    return false;
  }
  const accounts = (channel as { accounts?: Record<string, unknown> }).accounts;
  if (!accounts || typeof accounts !== "object") {
    return false;
  }
  return Object.hasOwn(accounts, accountId);
}

export async function collectChannelSecurityFindingsCore(params: {
  cfg: OpenClawConfig;
  sourceConfig?: OpenClawConfig;
  plugins: ChannelPlugin[];
  mode?: "audit" | "doctor";
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  const principalRoutes: DmPrincipalRoute[] = [];
  const sourceConfig = params.sourceConfig ?? params.cfg;
  const includeAuditOnly = params.mode !== "doctor";
  const recordPrincipal = (
    plugin: ChannelPlugin,
    route: ResolvedAgentRoute,
    sessionKey: string,
    logicalPrincipalKey: string,
    indexNamespaces = false,
  ) => {
    const canonicalKey = canonicalizeMainSessionAlias({
      cfg: params.cfg,
      agentId: route.agentId,
      sessionKey,
    });
    const principal = {
      accountKey: `${plugin.id}-${route.accountId}`,
      logicalPrincipalKey,
      bucketKey: `${route.agentId}\0${canonicalKey}`,
    };
    principalRoutes.push(principal);
    if (!indexNamespaces) {
      return;
    }
    const parsed = parseSessionDeliveryRoute(canonicalKey);
    const directChannel =
      parsed?.peerKind === "direct" || parsed?.peerKind === "dm" ? parsed.channel : undefined;
    if (directChannel || (sessionKey === route.sessionKey && route.dmScope === "per-peer")) {
      principalRoutes.push({ ...principal, bucketKey: `${route.agentId}\0symbolic:dm:peer` });
    }
    if (directChannel) {
      principalRoutes.push({
        ...principal,
        bucketKey: `${route.agentId}\0symbolic:dm:channel:${directChannel}`,
      });
    }
  };

  const inspectChannelAccount = async (
    plugin: (typeof params.plugins)[number],
    cfg: OpenClawConfig,
    accountId: string,
  ) => {
    if (plugin.config.inspectAccount) {
      return await plugin.config.inspectAccount(cfg, accountId);
    }
    return await inspectReadOnlyChannelAccount({
      channelId: plugin.id,
      cfg,
      accountId,
    });
  };

  const resolveChannelAuditAccount = async (
    plugin: (typeof params.plugins)[number],
    accountId: string,
  ) => {
    const diagnostics: string[] = [];
    const sourceInspectedAccount = await inspectChannelAccount(plugin, sourceConfig, accountId);
    const resolvedInspectedAccount = await inspectChannelAccount(plugin, params.cfg, accountId);
    const sourceInspection = sourceInspectedAccount as {
      enabled?: boolean;
      configured?: boolean;
    } | null;
    const resolvedInspection = resolvedInspectedAccount as {
      enabled?: boolean;
      configured?: boolean;
    } | null;
    let resolvedAccount = resolvedInspectedAccount;
    if (!resolvedAccount) {
      try {
        resolvedAccount = await resolveChannelAccount({ plugin, cfg: params.cfg, accountId });
      } catch (error) {
        diagnostics.push(
          `${plugin.id}:${accountId}: failed to resolve account (${formatErrorMessage(error)}).`,
        );
      }
    }
    if (!resolvedAccount && sourceInspectedAccount) {
      resolvedAccount = sourceInspectedAccount;
    }
    if (!resolvedAccount) {
      return {
        account: {},
        enabled: false,
        configured: false,
        diagnostics,
      };
    }
    const useSourceUnavailableAccount = Boolean(
      // Secret resolution can replace a configured account with an unresolved
      // placeholder. Use source config when needed so audits still explain the
      // originally configured credential surface.
      sourceInspectedAccount &&
      hasConfiguredUnavailableCredentialStatus(sourceInspectedAccount) &&
      (!hasResolvedCredentialValue(resolvedAccount) ||
        (sourceInspection?.configured === true && resolvedInspection?.configured === false)),
    );
    const account = useSourceUnavailableAccount ? sourceInspectedAccount : resolvedAccount;
    const selectedInspection = useSourceUnavailableAccount ? sourceInspection : resolvedInspection;
    const accountRecord = asNullableRecord(account);
    const accountFlags = { enabled: true, configured: true };
    // Preserve synchronous enabled evaluation and await only the configured hook.
    for (const field of ["enabled", "configured"] as const) {
      const inspected = selectedInspection?.[field];
      if (typeof inspected === "boolean") {
        accountFlags[field] = inspected;
        continue;
      }
      const stored = accountRecord?.[field];
      if (typeof stored === "boolean") {
        accountFlags[field] = stored;
        continue;
      }
      try {
        if (field === "enabled" && plugin.config.isEnabled) {
          accountFlags.enabled = plugin.config.isEnabled(account, params.cfg);
        } else if (field === "configured" && plugin.config.isConfigured) {
          accountFlags.configured = await plugin.config.isConfigured(account, params.cfg);
        }
      } catch (error) {
        accountFlags[field] = false;
        diagnostics.push(
          `${plugin.id}:${accountId}: failed to evaluate ${field} state (${formatErrorMessage(error)}).`,
        );
      }
    }

    return { account, ...accountFlags, diagnostics };
  };

  const warnDmPolicy = async (input: {
    label: string;
    provider: ChannelId;
    accountId: string;
    dmPolicy: string;
    allowFrom?: Array<string | number> | null;
    policyPath?: string;
    allowFromPath: string;
    approveHint: string;
    normalizeEntry?: (raw: string) => string;
  }) => {
    const policyPath = input.policyPath ?? `${input.allowFromPath}policy`;
    // DM allowlist audit may need channel-specific normalization and async
    // account ownership checks before classifying open/multi-user exposure.
    const auditState = await resolveDmAllowAuditState({
      provider: input.provider,
      accountId: input.accountId,
      allowFrom: input.allowFrom,
      accessGroups: params.cfg.accessGroups,
      dmPolicy: input.dmPolicy,
      normalizeEntry: input.normalizeEntry,
    });
    if (input.dmPolicy === "open") {
      const allowFromKey = `${input.allowFromPath}allowFrom`;
      findings.push({
        checkId: `channels.${input.provider}.dm.open`,
        severity: "critical",
        title: `${input.label} DMs are open`,
        detail: `${policyPath}="open" allows anyone to DM the bot.`,
        remediation: `Use pairing/allowlist; if you really need open DMs, check that ${allowFromKey} includes "*".`,
      });
      if (!auditState.hasDirectWildcard) {
        findings.push({
          checkId: `channels.${input.provider}.dm.open_invalid`,
          severity: "warn",
          title: `${input.label} DM config looks inconsistent`,
          detail: `"open" requires ${allowFromKey} to include "*".`,
        });
      }
    }

    if (input.dmPolicy === "disabled") {
      findings.push({
        checkId: `channels.${input.provider}.dm.disabled`,
        severity: "info",
        title: `${input.label} DMs are disabled`,
        detail: `${policyPath}="disabled" ignores inbound DMs.`,
      });
      return auditState;
    }

    if (auditState.missingAccessGroups.length > 0) {
      const missingList = formatAccessGroupList(
        auditState.missingAccessGroups.map((name) => `accessGroup:${sanitizeAuditText(name)}`),
      );
      findings.push({
        checkId: `channels.${input.provider}.dm.access_group_missing`,
        severity: "warn",
        title: `${input.label} DM allowlist references missing access group`,
        detail: `${input.allowFromPath}allowFrom references undefined access group(s) (${missingList}); missing groups fail closed and grant no DM access.`,
      });
    }

    if (auditState.dynamicAccessGroups.length > 0) {
      const supported: string[] = [];
      const unsupported: string[] = [];
      for (const { name, type } of auditState.dynamicAccessGroups) {
        const entries = isDynamicAccessGroupSupportedForChannel(type, input.provider)
          ? supported
          : unsupported;
        entries.push(`accessGroup:${sanitizeAuditText(name)} (${sanitizeAuditText(type)})`);
      }
      const checkId = `channels.${input.provider}.dm.access_group_dynamic`;
      if (unsupported.length > 0) {
        const unsupportedList = formatAccessGroupList(unsupported);
        const supportedNote =
          supported.length > 0
            ? ` Static audit cannot enumerate supported dynamic group(s) (${formatAccessGroupList(supported)}) or their multi-user DM session collisions offline.`
            : "";
        findings.push({
          checkId,
          severity: "warn",
          title: `${input.label} DM allowlist uses unsupported dynamic access group`,
          detail: `${input.allowFromPath}allowFrom references non-static access group(s) unsupported on ${input.provider} (${unsupportedList}); unsupported dynamic groups fail closed and grant no DM access.${supportedNote}`,
        });
      } else {
        const supportedList = formatAccessGroupList(supported);
        findings.push({
          checkId,
          severity: "info",
          title: `${input.label} DM allowlist uses dynamic access group`,
          detail: `${input.allowFromPath}allowFrom references dynamic access group(s) (${supportedList}); static audit cannot enumerate dynamic group members or multi-user DM session collisions offline.`,
        });
      }
    }

    if (
      input.dmPolicy !== "open" &&
      !auditState.hasWildcard &&
      auditState.admittedPrincipals.length === 0 &&
      !auditState.hasSupportedDynamicAccessGroup
    ) {
      findings.push({
        checkId: `channels.${input.provider}.dm.locked`,
        severity: "info",
        title: `${input.label} DMs are locked`,
        detail: `${policyPath}="${input.dmPolicy}" has no admitted senders; unknown senders are blocked or receive a pairing code.`,
        remediation: input.approveHint,
      });
    }
    return auditState;
  };

  for (const plugin of params.plugins) {
    if (!plugin.security) {
      continue;
    }
    const accountIds = plugin.config.listAccountIds(sourceConfig);
    const defaultAccountId = resolveChannelDefaultAccountId({
      plugin,
      cfg: sourceConfig,
      accountIds,
    });
    const orderedAccountIds = uniqueStrings([defaultAccountId, ...accountIds]);

    for (const accountId of orderedAccountIds) {
      const hasExplicitAccountPath = hasExplicitProviderAccountConfig(
        sourceConfig,
        plugin.id,
        accountId,
      );
      const { account, enabled, configured, diagnostics } = await resolveChannelAuditAccount(
        plugin,
        accountId,
      );
      for (const diagnostic of diagnostics) {
        findings.push({
          checkId: `channels.${plugin.id}.account.read_only_resolution`,
          severity: "warn",
          title: `[secrets] ${plugin.meta.label ?? plugin.id} account could not be fully resolved`,
          detail: diagnostic,
          remediation:
            "Make the referenced secrets available in this shell or run with a running gateway snapshot so security audit can inspect the full channel configuration.",
        });
      }
      if (!enabled || !configured) {
        continue;
      }

      const accountNote =
        orderedAccountIds.length > 1 || hasExplicitAccountPath ? ` (account: ${accountId})` : "";
      const accountConfig =
        (account as { config?: Record<string, unknown> } | null | undefined)?.config ??
        asNullableRecord(account);
      const dmPolicy = await resolvePluginDmPolicy({
        plugin,
        cfg: params.cfg,
        accountId,
        account,
      });
      const nameMatchingEnabled = isDangerousNameMatchingEnabled(accountConfig);
      const mutableToolKeys = [
        ...mutableToolsBySenderKeys(
          accountConfig,
          hasExplicitAccountPath
            ? `channels.${plugin.id}.accounts.${accountId}`
            : `channels.${plugin.id}`,
        ),
      ];
      if (mutableToolKeys.length > 0) {
        const uniqueScopes = [...new Set(mutableToolKeys.map((entry) => entry.path))];
        findings.push({
          checkId: `channels.${plugin.id}.toolsBySender.mutable_entries`,
          severity: "warn",
          title: `${plugin.meta.label ?? plugin.id} toolsBySender uses mutable sender keys${accountNote}`,
          detail: `${mutableToolKeys.length} toolsBySender ${mutableToolKeys.length === 1 ? "entry" : "entries"} in ${uniqueScopes
            .slice(0, 3)
            .join(
              ", ",
            )}${uniqueScopes.length > 3 ? ", …" : ""} match mutable username:/name: sender attributes. Because group members can change their display names or handles, another sender could select that tool policy override.`,
          remediation:
            "Prefer stable id: keys in toolsBySender, especially for entries that grant extra tools or override group deny rules.",
        });
      }
      const configuredEntries = (dmPolicy?.allowFrom ?? [])
        .map(String)
        .filter((raw) => raw.trim() !== "*");
      const mutableEntries = configuredEntries.filter(
        // Symbolic groups resolve membership separately; they are not identifier entries.
        (raw) =>
          parseAccessGroupAllowFromEntry(raw) === null &&
          dmPolicy?.classifyEntryAuthentication?.(raw) === "mutable",
      ).length;
      if (includeAuditOnly && nameMatchingEnabled) {
        findings.push({
          checkId: `channels.${plugin.id}.allowFrom.dangerous_name_matching_enabled`,
          severity: "info",
          title: `${plugin.meta.label ?? plugin.id} dangerous name matching is enabled${accountNote}`,
          detail:
            "dangerouslyAllowNameMatching=true enables mutable aliases (changeable/shared labels, weak even when honestly set) for sender authorization. Exact, stable identifiers with unproven ownership are a separate weak class; ingress diagnostics distinguish mutable_identifier_disabled from identifier_authentication_too_weak." +
            (dmPolicy?.classifyEntryAuthentication
              ? ` ${mutableEntries} of ${configuredEntries.length} allowFrom entries depend on mutable matching and would stop authorizing if dangerouslyAllowNameMatching is disabled.`
              : ""),
          remediation:
            "Prefer stable sender IDs in allowlists, then disable dangerouslyAllowNameMatching.",
        });
      }

      if (!nameMatchingEnabled && mutableEntries > 0 && dmPolicy) {
        findings.push({
          checkId: `channels.${plugin.id}.allowFrom.mutable_entries_inert`,
          severity: "warn",
          title: `${plugin.meta.label ?? plugin.id} mutable allowFrom entries are inert${accountNote}`,
          detail: `${mutableEntries} of ${configuredEntries.length} entries in ${dmPolicy.allowFromPath}allowFrom only match mutable identifiers (display names/tags/aliases) and can never authorize a sender under the current policy, so they are silently inert.`,
          remediation:
            "Replace them with stable sender IDs; enabling dangerouslyAllowNameMatching is a discouraged break-glass alternative.",
        });
      }
      if (dmPolicy) {
        const auditState = await warnDmPolicy({
          label: `${plugin.meta.label ?? plugin.id}${accountNote}`,
          provider: plugin.id,
          accountId,
          dmPolicy: dmPolicy.policy,
          allowFrom: dmPolicy.allowFrom,
          policyPath: dmPolicy.policyPath,
          allowFromPath: dmPolicy.allowFromPath,
          approveHint: dmPolicy.approveHint,
          normalizeEntry: dmPolicy.normalizeEntry,
        });
        if (dmPolicy.policy !== "disabled") {
          const dmRouting = plugin.security.dmRouting;
          const admittedPrincipals = uniqueStrings([
            ...auditState.admittedPrincipals,
            ...(auditState.hasWildcard
              ? listExactDirectMessageBindingPeerIds({
                  cfg: params.cfg,
                  channel: plugin.id,
                  accountId,
                })
              : []),
          ]);
          // Missing ownership is an audit finding, not an execution request. Keep
          // checking bound principals and sibling accounts without inventing a route.
          for (const principalId of [
            ...admittedPrincipals,
            ...(auditState.hasWildcard ? [undefined] : []),
          ]) {
            const principalContext = {
              cfg: params.cfg,
              accountId,
              account,
              ...(principalId === undefined ? {} : { principalId }),
            };
            const channelDmScope = dmRouting?.resolveDmScope?.(principalContext);
            let route: ResolvedAgentRoute;
            try {
              route = resolveAgentRoute({
                cfg: params.cfg,
                channel: plugin.id,
                accountId,
                peer: { kind: "direct", id: principalId ?? "" },
                dmScope: channelDmScope,
              });
            } catch (error) {
              if (!(error instanceof AgentSelectionRequiredError)) {
                throw error;
              }
              findings.push({
                checkId: `channels.${plugin.id}.routing.owner_missing.${accountId}`,
                severity: "warn",
                title: `${plugin.meta.label ?? plugin.id}${accountNote} routing has no explicit owner`,
                detail: error.message,
                remediation: error.hint,
              });
              continue;
            }
            const result = dmRouting?.resolveDmRoute?.({ ...principalContext, route });
            if (principalId !== undefined) {
              const sessionKey =
                result && "sessionKey" in result ? result.sessionKey : route.sessionKey;
              const linkedIdentity = resolveLinkedDirectPeerId({
                identityLinks: params.cfg.session?.identityLinks,
                channel: plugin.id,
                peerId: principalId,
              });
              recordPrincipal(
                plugin,
                route,
                sessionKey,
                linkedIdentity
                  ? `linked:${normalizeLowercaseStringOrEmpty(linkedIdentity)}`
                  : `direct:${plugin.id}:${route.accountId}:${normalizeLowercaseStringOrEmpty(principalId)}`,
                true,
              );
              continue;
            }
            const customRoute = dmRouting?.resolveDmRoute;
            if (customRoute && !result) {
              findings.push({
                checkId: `channels.${plugin.id}.dm.wildcard_routing_unverified.${route.accountId}`,
                severity: "warn",
                title: `${plugin.meta.label ?? plugin.id}${accountNote} wildcard DM isolation is unverified`,
                detail:
                  "dmRouting.resolveDmRoute returned no unknown-principal policy; isolation for arbitrary senders cannot be established.",
              });
            }
            const useCoreRoute =
              !customRoute || Boolean(result && "kind" in result && result.kind === "core");
            const sessionKey =
              result && "sessionKey" in result
                ? result.sessionKey
                : useCoreRoute && route.dmScope === "main"
                  ? route.sessionKey
                  : undefined;
            if (sessionKey) {
              for (const suffix of ["1", "2"]) {
                recordPrincipal(
                  plugin,
                  route,
                  sessionKey,
                  `wildcard:shared:${plugin.id}-${route.accountId}:${suffix}`,
                );
              }
            } else if (
              useCoreRoute &&
              (route.dmScope === "per-channel-peer" || route.dmScope === "per-peer")
            ) {
              const namespaces =
                route.dmScope === "per-peer" ? ["peer"] : [`channel:${plugin.id}`, "peer"];
              for (const namespace of namespaces) {
                principalRoutes.push({
                  accountKey: `${plugin.id}-${route.accountId}`,
                  logicalPrincipalKey: `wildcard:${route.dmScope}:${plugin.id}-${route.accountId}`,
                  bucketKey: `${route.agentId}\0symbolic:dm:${namespace}`,
                });
              }
            }
          }
        }
      }

      if (plugin.security.collectWarnings) {
        const warnings = await plugin.security.collectWarnings({
          cfg: params.cfg,
          accountId,
          account,
        });
        for (const warning of warnings ?? []) {
          if (typeof warning !== "string") {
            findings.push(warning);
            continue;
          }
          const trimmed = warning.trim();
          if (!trimmed) {
            continue;
          }
          findings.push({
            checkId: `channels.${plugin.id}.warning.${findings.length + 1}`,
            // The legacy collectWarnings contract records warnings only. Producers that need
            // critical or informational severity must return a structured audit finding.
            severity: "warn",
            title: `${plugin.meta.label ?? plugin.id} security warning`,
            detail: trimmed.replace(/^-\s*/, ""),
          });
        }
      }
      if (includeAuditOnly && plugin.security.collectAuditFindings) {
        const auditFindings = await plugin.security.collectAuditFindings({
          cfg: params.cfg,
          sourceConfig,
          accountId,
          account,
          orderedAccountIds,
          hasExplicitAccountPath,
        });
        for (const finding of auditFindings ?? []) {
          findings.push(finding);
        }
      }
    }
  }

  const routesByBucket = new Map<string, DmPrincipalRoute[]>();
  for (const route of principalRoutes) {
    const routes = routesByBucket.get(route.bucketKey) ?? [];
    routes.push(route);
    routesByBucket.set(route.bucketKey, routes);
  }
  const groupedRoutes = [...routesByBucket.entries()].filter(
    ([, routes]) => new Set(routes.map((route) => route.logicalPrincipalKey)).size > 1,
  );
  const broadWildcardAgents = new Set(
    groupedRoutes
      .filter(
        ([bucketKey, routes]) =>
          bucketKey.endsWith("\0symbolic:dm:peer") &&
          routes.some((route) => route.logicalPrincipalKey.startsWith("wildcard:per-peer:")),
      )
      .map(([bucketKey]) => bucketKey.split("\0", 1)[0]),
  );
  const collisions = groupedRoutes
    .filter(([bucketKey, routes]) => {
      if (!bucketKey.includes("\0symbolic:")) {
        return true;
      }
      const agentId = bucketKey.split("\0", 1)[0];
      if (bucketKey.endsWith("\0symbolic:dm:peer")) {
        return routes.some((route) => route.logicalPrincipalKey.startsWith("wildcard:per-peer:"));
      }
      return (
        !broadWildcardAgents.has(agentId) &&
        routes.some((route) => route.logicalPrincipalKey.startsWith("wildcard:per-channel-peer:"))
      );
    })
    .toSorted(([left], [right]) => left.localeCompare(right));
  for (const [collisionIndex, [bucketKey, routes]] of collisions.entries()) {
    const accountKeys = uniqueStrings(routes.map((route) => route.accountKey)).toSorted();
    const symbolic = bucketKey.includes("\0symbolic:");
    findings.push({
      checkId: `channels.dm.session_collision.${accountKeys.join("_")}.${collisionIndex + 1}`,
      severity: "warn",
      title: symbolic ? "DM principals may share a session" : "DM principals share a session",
      detail:
        `Collision topology ${collisionIndex + 1}: ${new Set(routes.map((route) => route.logicalPrincipalKey)).size} distinct admitted DM principals from ${accountKeys.join(", ")} ` +
        `${symbolic ? "can resolve" : "resolve"} to the same session bucket owned by agent "${bucketKey.split("\0", 1)[0]}"` +
        (params.cfg.session?.scope === "global" ? ' under session.scope="global".' : ".") +
        " This can leak context across users.",
      remediation:
        "Set the effective DM route to an account-safe isolated scope; update the matching binding or session.dmScope as applicable.",
    });
  }

  return dedupeByKey(findings, (finding) =>
    [
      finding.checkId,
      finding.severity,
      finding.title,
      finding.detail ?? "",
      finding.remediation ?? "",
    ].join("\n"),
  );
}
