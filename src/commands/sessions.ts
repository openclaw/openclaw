import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type {
  ModelChoice,
  ModelRuntimeChoice,
  ModelsListResult,
} from "../../packages/gateway-protocol/src/schema/model-catalog.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getTerminalTableWidth, renderTable } from "../../packages/terminal-core/src/table.js";
import { colorize, isRich, theme } from "../../packages/terminal-core/src/theme.js";
import { readAcpSessionMetaForEntries } from "../acp/runtime/session-meta-readonly.js";
import { resolveCurrentSessionAgentRuntimeMetadata } from "../agents/agent-runtime-metadata.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { resolveModelContextWindowProfile } from "../agents/model-context-window.js";
import { prepareCliProviderClassifier } from "../agents/model-selection.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { resolveRuntimePolicySessionKey } from "../auto-reply/reply/runtime-policy-session-key.js";
import { normalizeChatType } from "../channels/chat-type.js";
import { resolveBaseConversationId } from "../channels/plugins/session-conversation.js";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveFreshSessionTotalTokens, resolveSessionTotalTokens } from "../config/sessions.js";
import { resolveProjectedSessionContextTokens } from "../config/sessions/context-token-provenance.js";
import { listSessionEntriesReadOnly } from "../config/sessions/session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { resolveStoredSessionKeyForAgentStore } from "../gateway/session-store-key.js";
import { info } from "../globals.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { classifySessionKind, type SessionKind } from "../sessions/classify-session-kind.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { sortAndLimitBy } from "../shared/sort-and-limit.js";
import { resolveAgentRuntimeLabel } from "../status/agent-runtime-label.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../utils/delivery-context.read.js";
import { formatTokenCount } from "../utils/token-format.js";
import { resolveCommandSessionStoreTargets } from "./session-store-targets.js";
import { resolveSessionDisplayModelRef } from "./sessions-display-model.js";
import {
  formatSessionAgeCell,
  formatSessionFlagsCell,
  formatSessionKeyCell,
  formatSessionModelCell,
  toSessionDisplayRow,
} from "./sessions-table.js";

const DEFAULT_SESSIONS_LIMIT = 100;

function toSessionCatalogEntry(
  model: ModelChoice,
  runtime: ModelChoice | ModelRuntimeChoice = model,
): ModelCatalogEntry {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    contextWindow: runtime.contextWindow,
    contextTokens: runtime.contextTokens,
    contextWindows: runtime.contextWindows,
    contextWindowDefault: runtime.contextWindowDefault,
    ...(runtime.agentRuntime && !["auto", "openclaw"].includes(runtime.agentRuntime.id)
      ? { nativeRuntime: runtime.agentRuntime.id }
      : {}),
  };
}

function parseSessionsLimit(value: string | number | undefined): number | undefined | null {
  if (value === undefined) {
    return DEFAULT_SESSIONS_LIMIT;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.toLowerCase() === "all") {
      return undefined;
    }
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    return parseStrictPositiveInteger(trimmed) ?? null;
  }
  return Number.isInteger(value) && value > 0 ? value : null;
}

const colorByPct = (label: string, pct: number | null, rich: boolean) => {
  if (!rich || pct === null) {
    return label;
  }
  if (pct >= 95) {
    return theme.error(label);
  }
  if (pct >= 80) {
    return theme.warn(label);
  }
  if (pct >= 60) {
    return theme.success(label);
  }
  return theme.muted(label);
};

// Matches `openclaw status` semantics: show the recorded total whenever one
// exists, and withhold only the percentage when freshness provenance is missing.
const formatTokensCell = (
  total: number | undefined,
  freshTotal: number | undefined,
  contextTokens: number | null,
  rich: boolean,
) => {
  const ctxLabel = contextTokens ? formatTokenCount(contextTokens) : "?";
  if (total === undefined) {
    const label = `unknown/${ctxLabel} (?%)`;
    return rich ? theme.muted(label) : label;
  }
  const pct =
    contextTokens && freshTotal !== undefined
      ? Math.min(999, Math.round((freshTotal / contextTokens) * 100))
      : null;
  const label = `${formatTokenCount(total)}/${ctxLabel} (${pct ?? "?"}%)`;
  return colorByPct(label, pct, rich);
};

const formatKindCell = (kind: SessionKind, rich: boolean) => {
  const colors = {
    group: theme.accentBright,
    global: theme.warn,
    direct: theme.accent,
    cron: theme.muted,
    "spawn-child": theme.muted,
    unknown: theme.muted,
  };
  return colorize(rich, colors[kind], kind);
};

function resolveSessionStoreDisplayPath(target: { agentId: string; storePath: string }): string {
  return resolveSqliteTargetFromSessionStorePath(target.storePath, {
    agentId: target.agentId,
  }).path;
}

function stripChannelRecipientPrefix(
  value: string | undefined,
  channel: string | undefined,
): string | undefined {
  const raw = normalizeOptionalString(value);
  const normalizedChannel = normalizeOptionalLowercaseString(channel);
  if (!raw || !normalizedChannel) {
    return raw;
  }
  const prefix = `${normalizedChannel}:`;
  if (!raw.toLowerCase().startsWith(prefix)) {
    return raw;
  }
  // Topic scope is routing detail, not the peer id used by runtime-policy display.
  return resolveBaseConversationId(normalizedChannel, raw.slice(prefix.length));
}

export async function sessionsCommand(
  opts: {
    json?: boolean;
    store?: string;
    active?: string;
    agent?: string;
    allAgents?: boolean;
    limit?: string | number;
  },
  runtime: RuntimeEnv,
) {
  const signal = getAsyncWorkSignal();
  const aggregateAgents = opts.allAgents === true;
  const cfg = await captureRuntimeConfigAsyncReader()();
  const { resolveModelContextTokenProjection } = await import("../agents/context.js");
  const { loadPreparedModelCatalogSnapshot } = await import("../agents/prepared-model-catalog.js");
  const { callGateway, isImplicitLocalGatewayTarget } = await import("../gateway/call.js");
  const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
  const targets = resolveCommandSessionStoreTargets({ cfg, opts });

  let activeMinutes: number | undefined;
  if (opts.active !== undefined) {
    const parsed = parseStrictPositiveInteger(opts.active);
    if (parsed === undefined) {
      const message = "--active must be a positive number of minutes, for example --active 30.";
      throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message });
    }
    activeMinutes = parsed;
  }

  const limit = parseSessionsLimit(opts.limit);
  if (limit === null) {
    const message = '--limit must be a positive integer or "all", for example --limit 25.';
    throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message });
  }

  const classifyCliProvider = prepareCliProviderClassifier(cfg);
  const activeSince = activeMinutes === undefined ? undefined : Date.now() - activeMinutes * 60_000;
  const quarantinedSessionKeys: string[] = [];
  const allEntries = targets.flatMap((target) => {
    return listSessionEntriesReadOnly({
      agentId: target.agentId,
      storePath: target.storePath,
      projection: "list",
      captureInvalidSessionKeys: (keys) => {
        for (const key of keys) {
          if (!quarantinedSessionKeys.includes(key)) {
            quarantinedSessionKeys.push(key);
          }
        }
      },
    })
      .filter(({ entry }) => activeSince === undefined || entry.updatedAt >= activeSince)
      .map(({ sessionKey, entry }) => ({ agentId: target.agentId, entry, sessionKey }));
  });
  const totalCount = allEntries.length;
  if (quarantinedSessionKeys.length > 0) {
    const shown = quarantinedSessionKeys.slice(0, 10).join(", ");
    const extra =
      quarantinedSessionKeys.length > 10 ? ` and ${quarantinedSessionKeys.length - 10} more` : "";
    runtime.error(
      `Quarantined ${quarantinedSessionKeys.length} session(s) with invalid rows (${shown}${extra}); run openclaw doctor --fix to repair.`,
    );
  }
  const sessionEntries = sortAndLimitBy(
    allEntries,
    limit,
    (a, b) => (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0),
  ).map(({ agentId: storeAgentId, entry, sessionKey }) => {
    const row = toSessionDisplayRow(sessionKey, entry);
    const agentId = parseAgentSessionKey(row.key)?.agentId ?? storeAgentId;
    const acpSessionKey = resolveStoredSessionKeyForAgentStore({
      cfg,
      agentId,
      sessionKey: row.key,
    });
    return { acpSessionKey, agentId, entry, row };
  });
  const acpSessionMetadata = await readAcpSessionMetaForEntries({
    cfg,
    entries: sessionEntries.map(({ acpSessionKey, agentId, entry }) => ({
      sessionKey: acpSessionKey,
      agentId,
      entry,
    })),
  });
  const catalogs = new Map<string, Promise<ModelCatalogSnapshot | undefined>>();
  let catalogWarningShown = false;
  const warnCatalogUnavailable = () => {
    if (!catalogWarningShown) {
      catalogWarningShown = true;
      runtime.error(
        "Could not read the active Gateway model catalog; showing configured or last verified capacity. Retry when the Gateway is reachable.",
      );
    }
  };
  const gatewayOwner =
    opts.store === undefined &&
    sessionEntries.length > 0 &&
    (await isImplicitLocalGatewayTarget({ config: cfg }))
      ? await readActiveGatewayLockIdentity({ requireInspection: true }).catch(() => {
          warnCatalogUnavailable();
          return undefined;
        })
      : undefined;
  const rows = await Promise.all(
    sessionEntries.map(async ({ acpSessionKey, agentId, entry, row }, index) => {
      const acpMeta = acpSessionMetadata[index];
      const acpRuntime = acpMeta != null;
      // ACP rows need stored-key metadata before model/runtime resolution so
      // bridge sessions and true ACP runtime sessions display differently.
      let modelRef = resolveSessionDisplayModelRef(cfg, row, classifyCliProvider, agentId);
      /** True ACP sessions use the child runtime's model, not the configured fallback. */
      if (acpRuntime && isAcpSessionKey(acpSessionKey)) {
        const acpAgentId = parseAgentSessionKey(acpSessionKey)?.agentId ?? "acp";
        modelRef = { provider: "acpx", model: `${acpAgentId}-acp` };
      }
      if (!modelRef) {
        // No stored and no configured model leaves nothing model-derived to show.
        return Object.assign(row, {
          agentId,
          acpRuntime,
          agentRuntime: undefined,
          contextTokens: undefined,
          displayModelRef: undefined,
          kind: classifySessionKind(row.key, entry),
          runtimePolicySessionKey: undefined,
          runtimeLabel: "",
        });
      }
      const agentRuntime = resolveCurrentSessionAgentRuntimeMetadata({
        cfg,
        agentId,
        sessionEntry: entry,
        provider: modelRef.provider,
        model: modelRef.model,
        sessionKey: acpSessionKey,
        acpRuntime,
        acpBackend: acpMeta?.backend,
      });
      const catalogKey = `${agentId}\0${entry.spawnedWorkspaceDir ?? ""}\0${modelRef.provider}`;
      let pendingCatalog = catalogs.get(catalogKey);
      if (!pendingCatalog) {
        const readSavedCatalog = () =>
          loadPreparedModelCatalogSnapshot({
            config: cfg,
            agentId,
            workspaceDir: entry.spawnedWorkspaceDir,
            readOnly: true,
            providerDiscoveryProviderIds: [modelRef.provider],
          }).catch(() => undefined);
        // The agent catalog cannot supply another spawned workspace's capacity.
        const useGatewayCatalog =
          gatewayOwner &&
          (!entry.spawnedWorkspaceDir ||
            entry.spawnedWorkspaceDir === resolveAgentWorkspaceDir(cfg, agentId));
        pendingCatalog = useGatewayCatalog
          ? callGateway<ModelsListResult>({
              config: cfg,
              localPortOverride: gatewayOwner.port,
              signal,
              method: "models.list",
              params: {
                agentId,
                provider: modelRef.provider,
                view: "all",
                includeDetails: true,
                includeDefaultModels: false,
                preparedOnly: true,
              },
            })
              .then(({ models }) => ({
                entries: models.map((model) => toSessionCatalogEntry(model)),
                routeVariants: models.flatMap((model) =>
                  [model, ...(model.runtimeChoices ?? [])].map((choice) =>
                    toSessionCatalogEntry(model, choice),
                  ),
                ),
              }))
              .catch(() => {
                if (signal?.aborted) {
                  return undefined;
                }
                warnCatalogUnavailable();
                return readSavedCatalog();
              })
          : readSavedCatalog();
        catalogs.set(catalogKey, pendingCatalog);
      }
      const catalog = await pendingCatalog;
      const logicalEntry = findModelInCatalog(
        catalog?.entries ?? [],
        modelRef.provider,
        modelRef.model,
      );
      if (agentRuntime.id === "auto") {
        agentRuntime.id = resolveEffectiveAgentRuntime({
          cfg,
          agentScope: { kind: "prepared", agentId },
          sessionKey: acpSessionKey,
          sessionEntry: entry,
          provider: modelRef.provider,
          modelId: modelRef.model,
          modelApi: logicalEntry?.api,
          modelBaseUrl: logicalEntry?.baseUrl,
        });
      }
      const catalogEntry =
        logicalEntry &&
        selectModelCatalogRuntimeEntry({
          entry: logicalEntry,
          routeVariants: catalog?.routeVariants ?? [],
          runtimeId: agentRuntime.id,
          allowApiFallback: false,
        }).entry;
      const modelContext = resolveModelContextTokenProjection({
        cfg,
        provider: modelRef.provider,
        model: modelRef.model,
        modelContextWindow: resolveModelContextWindowProfile({
          catalogEntry,
          selected: entry.contextWindow,
        }).contextTokens,
        modelContextTokens: catalogEntry?.contextTokens,
        allowCacheLookup: false,
        allowAsyncLoad: false,
      });
      const contextTokens = resolveProjectedSessionContextTokens({
        entry,
        provider: modelRef.provider,
        model: modelRef.model,
        agentHarnessId: agentRuntime.id,
        resolvedContextTokens: modelContext.contextTokens,
        authoredContextTokens: modelContext.authoredContextTokens,
      });
      const kind = classifySessionKind(row.key, entry);
      const key = row.key;
      const origin = sessionDeliveryOrigin(entry);
      const deliveryContext = deliveryContextFromSession(entry);
      const chatType = normalizeChatType(origin?.chatType ?? entry.chatType);
      let runtimePolicySessionKey: string | undefined;
      if (chatType === "direct") {
        const channel = normalizeOptionalString(
          origin?.provider ?? deliveryContext?.channel ?? origin?.surface,
        );
        const to = normalizeOptionalString(origin?.to ?? deliveryContext?.to);
        const from = normalizeOptionalString(origin?.from);
        const nativeDirectUserId = normalizeOptionalString(origin?.nativeDirectUserId);
        const peerId =
          nativeDirectUserId ??
          stripChannelRecipientPrefix(to, channel) ??
          stripChannelRecipientPrefix(from, channel);

        // Direct-message runtime policy can route by native user id, stripped
        // recipient, or sender; expose the derived key when it differs from the row.
        const resolvedPolicySessionKey = resolveRuntimePolicySessionKey({
          agentId,
          cfg,
          sessionKey: key,
          ctx: {
            SessionKey: key,
            AgentId: agentId,
            Provider: channel,
            Surface: normalizeOptionalString(origin?.surface),
            AccountId: normalizeOptionalString(origin?.accountId ?? deliveryContext?.accountId),
            ChatType: chatType,
            NativeDirectUserId: nativeDirectUserId,
            SenderId: peerId,
            OriginatingTo: to,
            From: from,
            To: to,
          },
        });
        runtimePolicySessionKey =
          resolvedPolicySessionKey && resolvedPolicySessionKey !== key
            ? resolvedPolicySessionKey
            : undefined;
      }
      let runtimeLabel = "";
      if (!opts.json) {
        const modelProvider = modelRef.provider;
        const id = normalizeOptionalLowercaseString(agentRuntime.id);
        const resolvedHarness = id && id !== "openclaw" && id !== "auto" ? id : undefined;
        runtimeLabel = resolveAgentRuntimeLabel({
          config: cfg,
          sessionEntry: entry,
          resolvedHarness,
          fallbackProvider: modelProvider,
          classifyCliProvider,
        });
      }
      return Object.assign(row, {
        agentId,
        acpRuntime,
        agentRuntime,
        contextTokens,
        displayModelRef: modelRef,
        kind,
        runtimePolicySessionKey,
        runtimeLabel,
      });
    }),
  );
  if (signal?.aborted) {
    return;
  }
  const hasMore = rows.length < totalCount;

  if (opts.json) {
    const multi = targets.length > 1;
    const aggregate = aggregateAgents || multi;
    writeRuntimeJson(runtime, {
      path: aggregate || !targets[0] ? null : resolveSessionStoreDisplayPath(targets[0]),
      stores: aggregate
        ? targets.map((target) => ({
            agentId: target.agentId,
            path: resolveSessionStoreDisplayPath(target),
          }))
        : undefined,
      allAgents: aggregateAgents ? true : undefined,
      count: rows.length,
      totalCount,
      ...(quarantinedSessionKeys.length > 0 ? { quarantinedSessionKeys } : {}),
      limitApplied: limit ?? null,
      hasMore,
      activeMinutes: activeMinutes ?? null,
      sessions: rows.map(({ displayModelRef: modelRef, runtimeLabel, ...row }) => {
        void runtimeLabel;
        return Object.assign(row, {
          totalTokens: resolveSessionTotalTokens(row) ?? null,
          totalTokensFresh: resolveFreshSessionTotalTokens(row) !== undefined,
          contextTokens: row.contextTokens ?? null,
          modelProvider: modelRef?.provider ?? null,
          model: modelRef?.model ?? null,
        });
      }),
    });
    return;
  }

  const primaryTarget = targets[0];
  if (primaryTarget && targets.length === 1 && !aggregateAgents) {
    runtime.log(
      info(terminalText`Session store: ${resolveSessionStoreDisplayPath(primaryTarget)}`),
    );
  } else {
    runtime.log(
      info(
        terminalText`Session stores: ${targets.length} (${targets.map((t) => t.agentId).join(", ")})`,
      ),
    );
  }
  runtime.log(
    info(
      hasMore && limit !== undefined
        ? `Sessions listed: ${rows.length} of ${totalCount} (limit ${limit})`
        : `Sessions listed: ${rows.length}`,
    ),
  );
  if (activeMinutes) {
    runtime.log(info(`Filtered to last ${activeMinutes} minute(s)`));
  }
  if (rows.length === 0) {
    runtime.log("No sessions found.");
    return;
  }

  const rich = isRich();
  const showAgentColumn = aggregateAgents || targets.length > 1;
  runtime.log(
    renderTable({
      width: getTerminalTableWidth(),
      columns: [
        ...(showAgentColumn ? [{ key: "agent", header: "Agent" }] : []),
        { key: "kind", header: "Kind" },
        { key: "key", header: "Key" },
        { key: "age", header: "Age" },
        { key: "model", header: "Model" },
        { key: "runtime", header: "Runtime" },
        { key: "tokens", header: "Tokens (ctx %)" },
        { key: "flags", header: "Flags", flex: true },
      ].map((column) =>
        Object.assign(column, { header: colorize(rich, theme.heading, column.header) }),
      ),
      rows: rows.map((row) => ({
        agent: colorize(rich, theme.accentBright, terminalText`${row.agentId}`),
        kind: formatKindCell(row.kind, rich),
        key: formatSessionKeyCell(row.key, rich),
        age: formatSessionAgeCell(row.updatedAt, rich),
        model: formatSessionModelCell(row.displayModelRef?.model, rich),
        runtime: colorize(rich, theme.info, terminalText`${row.runtimeLabel}`),
        tokens: formatTokensCell(
          resolveSessionTotalTokens(row),
          resolveFreshSessionTotalTokens(row),
          row.contextTokens ?? null,
          rich,
        ),
        flags: formatSessionFlagsCell(row, rich),
      })),
    }).trimEnd(),
  );
}
