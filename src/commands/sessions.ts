import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import pLimit from "p-limit";
import type {
  ModelChoice,
  ModelRuntimeChoice,
  ModelsListResult,
} from "../../packages/gateway-protocol/src/schema/model-catalog.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getTerminalTableWidth, renderTable } from "../../packages/terminal-core/src/table.js";
import { colorize, isRich, theme } from "../../packages/terminal-core/src/theme.js";
import { readAcpSessionMetaForEntries } from "../acp/runtime/session-meta-readonly.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { createModelCatalogView } from "../agents/model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { resolveModelContextWindowProfile } from "../agents/model-context-window.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { resolveRuntimePolicySessionKey } from "../auto-reply/reply/runtime-policy-session-key.js";
import { normalizeChatType } from "../channels/chat-type.js";
import { resolveBaseConversationId } from "../channels/plugins/session-conversation.js";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveProjectedSessionContextTokens } from "../config/sessions/context-token-provenance.js";
import { listSessionEntriesReadOnly } from "../config/sessions/session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import {
  resolveFreshSessionTotalTokens,
  resolveSessionTotalTokens,
} from "../config/sessions/types.js";
import { resolveStoredSessionKeyForAgentStore } from "../gateway/session-store-key.js";
import { info } from "../globals.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { classifySessionKind, type SessionKind } from "../sessions/classify-session-kind.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { sortAndLimitBy } from "../shared/sort-and-limit.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../utils/delivery-context.read.js";
import { formatTokenCount } from "../utils/token-format.js";
import { resolveCommandSessionStoreTargets } from "./session-store-targets.js";
import {
  formatSessionAgeCell,
  formatSessionFlagsCell,
  formatSessionKeyCell,
  formatSessionModelCell,
  resolveSessionRowAgentId,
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
  return resolveBaseConversationId(normalizedChannel, raw.slice(prefix.length));
}

export async function sessionsCommand(
  opts: {
    json?: boolean;
    statusOnly?: boolean;
    store?: string;
    active?: string;
    agent?: string;
    allAgents?: boolean;
    limit?: string | number;
  },
  runtime: RuntimeEnv,
) {
  if (opts.statusOnly && !opts.json) {
    const message = "--status-only requires --json.";
    throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message });
  }
  const signal = getAsyncWorkSignal();
  const aggregateAgents = opts.allAgents === true;
  // Saved catalogs can reuse the derived plugin index only with a captured configuration.
  const { config: cfg } = await captureRuntimeConfigAsyncReader({ capture: true })();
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

  const activeSince = activeMinutes === undefined ? undefined : Date.now() - activeMinutes * 60_000;
  const allEntries = targets.flatMap((target) => {
    return listSessionEntriesReadOnly({
      agentId: target.agentId,
      storePath: target.storePath,
      projection: "list",
      includeParticipants: !opts.statusOnly,
      clone: false,
    })
      .filter(({ entry }) => activeSince === undefined || entry.updatedAt >= activeSince)
      .map(({ sessionKey, entry }) => ({ agentId: target.agentId, entry, sessionKey }));
  });
  const totalCount = allEntries.length;
  const selected = sortAndLimitBy(
    allEntries,
    limit,
    (a, b) => (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0),
  );
  const hasMore = selected.length < totalCount;
  const jsonMetadata = () => {
    const aggregate = aggregateAgents || targets.length > 1;
    return {
      path: aggregate || !targets[0] ? null : resolveSessionStoreDisplayPath(targets[0]),
      stores: aggregate
        ? targets.map((target) => ({
            agentId: target.agentId,
            path: resolveSessionStoreDisplayPath(target),
          }))
        : undefined,
      allAgents: aggregateAgents ? true : undefined,
      count: selected.length,
      totalCount,
      limitApplied: limit ?? null,
      hasMore,
      activeMinutes: activeMinutes ?? null,
    };
  };
  if (opts.statusOnly) {
    if (!signal?.aborted) {
      writeRuntimeJson(runtime, {
        ...jsonMetadata(),
        sessions: selected.map(({ agentId, sessionKey, entry }) => ({
          agentId: resolveSessionRowAgentId(sessionKey, agentId),
          key: sessionKey,
          status: entry.status,
        })),
      });
    }
    return;
  }

  const { resolveCurrentSessionAgentRuntimeMetadata } =
    await import("../agents/agent-runtime-metadata.js");
  const { createConfiguredModelWindowFilter } =
    await import("../agents/configured-model-windows.js");
  const { resolveModelContextTokenProjection } = await import("../agents/context.js");
  const { prepareCliProviderClassifier } = await import("../agents/model-selection.js");
  const { loadPreparedModelCatalogSnapshot } = await import("../agents/prepared-model-catalog.js");
  const { callGateway, isImplicitLocalGatewayTarget } = await import("../gateway/call.js");
  const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
  const { resolveAgentRuntimeLabel } = await import("../status/agent-runtime-label.js");
  const { resolveSessionDisplayModelRef } = await import("./sessions-display-model.js");
  const classifyCliProvider = prepareCliProviderClassifier(cfg);
  const sessionEntries = selected.map(({ agentId: storeAgentId, entry, sessionKey }) => {
    const row = toSessionDisplayRow(sessionKey, entry);
    const agentId = resolveSessionRowAgentId(row.key, storeAgentId);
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
  const prepareCatalog = (snapshot: ModelCatalogSnapshot | undefined) => {
    if (!snapshot) {
      return undefined;
    }
    const { entries, routeVariants } = snapshot;
    return { entries, view: createModelCatalogView({ cfg, catalog: entries, routeVariants }) };
  };
  const catalogs = new Map<string, Promise<ReturnType<typeof prepareCatalog>>>();
  const limitSavedCatalog = pLimit(1);
  const filterConfiguredModelWindows = createConfiguredModelWindowFilter(cfg);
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
  const prepareRow = (session: (typeof sessionEntries)[number], index: number) => {
    const { acpSessionKey, agentId, entry, row } = session;
    const acpMeta = acpSessionMetadata[index];
    const acpRuntime = acpMeta != null;
    let modelRef = resolveSessionDisplayModelRef(cfg, row, classifyCliProvider, agentId);
    const acpDisplayRef = acpRuntime && isAcpSessionKey(acpSessionKey);
    if (acpDisplayRef) {
      const acpAgentId = parseAgentSessionKey(acpSessionKey)?.agentId ?? "acp";
      modelRef = { provider: "acpx", model: `${acpAgentId}-acp` };
    }
    if (!modelRef) {
      return { session, index, acpRuntime, modelRef: undefined, pendingCatalog: undefined };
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
    const catalogKey = acpDisplayRef
      ? undefined
      : `${agentId}\0${entry.spawnedWorkspaceDir ?? ""}\0${modelRef.provider}`;
    let pendingCatalog = catalogKey === undefined ? undefined : catalogs.get(catalogKey);
    if (catalogKey !== undefined && !pendingCatalog) {
      const readSavedCatalog = () =>
        limitSavedCatalog(() => {
          if (signal?.aborted) {
            return undefined;
          }
          return loadPreparedModelCatalogSnapshot({
            config: cfg,
            agentId,
            workspaceDir: entry.spawnedWorkspaceDir,
            readOnly: true,
            providerDiscoveryProviderIds: [modelRef.provider],
          })
            .then((saved) => ({
              ...saved,
              entries: saved.entries.map(filterConfiguredModelWindows),
              routeVariants: saved.routeVariants.map(filterConfiguredModelWindows),
            }))
            .catch(() => undefined);
        });
      const useGatewayCatalog =
        gatewayOwner &&
        (!entry.spawnedWorkspaceDir ||
          entry.spawnedWorkspaceDir === resolveAgentWorkspaceDir(cfg, agentId));
      const snapshot = useGatewayCatalog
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
      pendingCatalog = snapshot.then(prepareCatalog);
      catalogs.set(catalogKey, pendingCatalog);
    }
    return { session, index, acpRuntime, modelRef, agentRuntime, pendingCatalog };
  };
  type RowPlan = ReturnType<typeof prepareRow>;
  const projectRow = (plan: RowPlan, catalog: ReturnType<typeof prepareCatalog>) => {
    const { agentId, acpSessionKey, entry, row } = plan.session;
    const { acpRuntime, modelRef, agentRuntime } = plan;
    if (!modelRef) {
      return {
        row: Object.assign(row, {
          agentId,
          acpRuntime,
          agentRuntime: undefined,
          contextTokens: undefined,
          kind: classifySessionKind(row.key, entry),
          runtimePolicySessionKey: undefined,
        }),
        displayModelRef: undefined,
        runtimeLabel: "",
      };
    }
    const logicalEntry =
      catalog && findModelInCatalog(catalog.entries, modelRef.provider, modelRef.model);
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
      catalog.view.selectRuntimeEntry({
        entry: logicalEntry,
        runtimeId: agentRuntime.id,
        allowApiFallback: false,
      }).entry;
    const contextWindowProfile = resolveModelContextWindowProfile({
      catalogEntry,
      selected: entry.contextWindow,
    });
    const modelContext = resolveModelContextTokenProjection({
      cfg,
      provider: modelRef.provider,
      model: modelRef.model,
      modelContextWindow: contextWindowProfile.contextTokens,
      contextWindowCap: contextWindowProfile.contextWindowCap,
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
    return {
      row: Object.assign(row, {
        agentId,
        acpRuntime,
        agentRuntime,
        contextTokens,
        kind,
        runtimePolicySessionKey,
      }),
      displayModelRef: modelRef,
      runtimeLabel,
    };
  };

  // A catalog can serve thousands of sessions. Wait once per request and preserve listing order by index.
  const groups = new Map<RowPlan["pendingCatalog"], RowPlan[]>();
  sessionEntries.forEach((session, index) => {
    const plan = prepareRow(session, index);
    const batch = groups.get(plan.pendingCatalog);
    if (batch) {
      batch.push(plan);
    } else {
      groups.set(plan.pendingCatalog, [plan]);
    }
  });
  catalogs.clear();
  const rows: ReturnType<typeof projectRow>[] = [];
  rows.length = sessionEntries.length;
  await Promise.all(
    Array.from(groups, async ([request, batch]) => {
      const catalog = await request;
      groups.delete(request);
      for (const plan of batch) {
        rows[plan.index] = projectRow(plan, catalog);
      }
    }),
  );
  if (signal?.aborted) {
    return;
  }

  if (opts.json) {
    writeRuntimeJson(runtime, {
      ...jsonMetadata(),
      sessions: rows.map(({ row, displayModelRef: modelRef }) => {
        return Object.assign(row, {
          createdActor: row.createdActor && structuredClone(row.createdActor),
          owner: row.owner && structuredClone(row.owner),
          participants: row.participants && structuredClone(row.participants),
          usageReport: row.usageReport && structuredClone(row.usageReport),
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
      rows: rows.map(({ row, displayModelRef, runtimeLabel }) => ({
        agent: colorize(rich, theme.accentBright, terminalText`${row.agentId}`),
        kind: formatKindCell(row.kind, rich),
        key: formatSessionKeyCell(row.key, rich),
        age: formatSessionAgeCell(row.updatedAt, rich),
        model: formatSessionModelCell(displayModelRef?.model, rich),
        runtime: colorize(rich, theme.info, terminalText`${runtimeLabel}`),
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
