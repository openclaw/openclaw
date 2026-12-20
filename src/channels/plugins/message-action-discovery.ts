import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { Type, type TSchema } from "typebox";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage, formatErrorStackWithMessage } from "../../infra/errors.js";
import {
  getPreparedMessageToolCatalog,
  type PreparedMessageToolCatalog,
} from "../../plugins/prepared-message-tool-catalog.js";
import { defaultRuntime } from "../../runtime.js";
import { isAccountEnabled } from "../../shared/account-enabled.js";
import {
  readChannelAccountConfigured,
  resolveChannelAccountEnabled,
} from "../account-configuration.js";
import { resolveChannelAccount } from "../account-resolution.js";
import { hasChannelMessageSender } from "../message/adapter.js";
import { normalizeAnyChannelId } from "../registry.js";
import { getChannelPlugin, getLoadedChannelPlugin, listChannelPlugins } from "./index.js";
import type { ChannelMessageCapability } from "./message-capabilities.js";
import {
  resolveBundledChannelMessageToolDiscoveryAdapter,
  type ChannelMessageToolDiscoveryAdapter,
} from "./message-tool-api.js";
import { createConfiguredMessageToolDiscoveryAdapter } from "./outbound-message-tool-discovery.js";
import type { AnyChannelPlugin } from "./types.plugin.js";
import type {
  ChannelMessageActionDiscoveryContext,
  ChannelMessageActionName,
  ChannelMessageToolDiscovery,
  ChannelMessageToolSchemaContribution,
} from "./types.public.js";

export type { PreparedMessageToolCatalog } from "../../plugins/prepared-message-tool-catalog.js";

export const listMessageActionDiscoveryChannels = (
  preparedMessageToolCatalog?: PreparedMessageToolCatalog,
) =>
  (preparedMessageToolCatalog ?? getPreparedMessageToolCatalog())?.channels ?? listChannelPlugins();

export type ChannelMessageActionDiscoveryInput = Omit<
  ChannelMessageActionDiscoveryContext,
  "cfg"
> & {
  cfg?: OpenClawConfig;
  channel?: string | null;
};

type ChannelMessageActionDiscoveryParams = ChannelMessageActionDiscoveryInput & {
  cfg: OpenClawConfig;
  preparedMessageToolCatalog?: PreparedMessageToolCatalog;
};

type ChannelMessageToolMediaSourceParamKeyInput = ChannelMessageActionDiscoveryParams & {
  action?: ChannelMessageActionName;
};

const loggedMessageActionErrors = new Set<string>();

function resolveMessageActionDiscoveryChannelId(raw?: string | null): string | undefined {
  return normalizeAnyChannelId(raw) ?? normalizeOptionalString(raw);
}

export function createMessageActionDiscoveryContext(
  params: ChannelMessageActionDiscoveryInput,
): ChannelMessageActionDiscoveryContext {
  const currentChannelProvider = resolveMessageActionDiscoveryChannelId(
    params.channel ?? params.currentChannelProvider,
  );
  return {
    cfg: params.cfg ?? {},
    ...(params.chatType ? { chatType: params.chatType } : {}),
    currentChannelId: params.currentChannelId,
    currentChannelProvider,
    currentThreadTs: params.currentThreadTs,
    currentMessageId: params.currentMessageId,
    accountId: params.accountId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.agentId,
    requesterSenderId: params.requesterSenderId,
    senderIsOwner: params.senderIsOwner,
  };
}

function describeMessageToolSafely(params: {
  pluginId: string;
  context: ChannelMessageActionDiscoveryContext;
  actions: ChannelMessageToolDiscoveryAdapter;
}): ChannelMessageToolDiscovery | null {
  try {
    return params.actions.describeMessageTool(params.context) ?? null;
  } catch (error) {
    reportDiscoveryError(params.pluginId, error);
    return null;
  }
}

function reportDiscoveryError(pluginId: string, error: unknown) {
  const message = formatErrorMessage(error);
  const key = `${pluginId}:describeMessageTool:${message}`;
  if (!loggedMessageActionErrors.has(key)) {
    loggedMessageActionErrors.add(key);
    const detail =
      error instanceof Error && error.stack ? formatErrorStackWithMessage(error) : message;
    defaultRuntime.error(
      `[message-action-discovery] ${pluginId}.actions.describeMessageTool failed: ${detail}`,
    );
  }
}

type ResolvedChannelMessageActionDiscovery = {
  actions: ChannelMessageActionName[];
  capabilities: readonly ChannelMessageCapability[];
  schemaContributions: ChannelMessageToolSchemaContribution[];
  mediaSourceParams: readonly string[];
};

type MessageToolMediaSourceParamMap = Partial<Record<ChannelMessageActionName, readonly string[]>>;

function normalizeMessageToolMediaSourceParams(
  mediaSourceParams: ChannelMessageToolDiscovery["mediaSourceParams"],
  action?: ChannelMessageActionName,
): readonly string[] {
  if (Array.isArray(mediaSourceParams)) {
    return mediaSourceParams;
  }
  if (!mediaSourceParams || typeof mediaSourceParams !== "object") {
    return [];
  }
  const scopedMediaSourceParams = mediaSourceParams as MessageToolMediaSourceParamMap;
  if (action) {
    const scoped = scopedMediaSourceParams[action];
    return Array.isArray(scoped) ? scoped : [];
  }
  return Object.values(scopedMediaSourceParams).flatMap((scoped) =>
    Array.isArray(scoped) ? scoped : [],
  );
}

export function resolveCurrentChannelMessageToolDiscoveryAdapter(
  channel?: string | null,
  preparedMessageToolCatalog?: PreparedMessageToolCatalog,
  cfg?: OpenClawConfig,
): {
  pluginId: string;
  actions: ChannelMessageToolDiscoveryAdapter;
} | null {
  const channelId = resolveMessageActionDiscoveryChannelId(channel);
  if (!channelId || !isAccountEnabled(cfg?.channels?.[channelId])) {
    return null;
  }
  const catalog = preparedMessageToolCatalog ?? getPreparedMessageToolCatalog();
  const prepared = catalog?.getChannel(channelId);
  const preparedActions = prepared?.actions ?? prepared?.outboundDiscovery;
  if (prepared && preparedActions) {
    return { pluginId: prepared.id, actions: preparedActions };
  }
  if (!catalog) {
    const loadedPlugin = getLoadedChannelPlugin(channelId);
    const actions =
      loadedPlugin &&
      (loadedPlugin.actions ?? createConfiguredMessageToolDiscoveryAdapter(loadedPlugin));
    if (actions) {
      return { pluginId: channelId, actions };
    }
  }
  const bundledActions = resolveBundledChannelMessageToolDiscoveryAdapter(channelId);
  if (bundledActions) {
    return {
      pluginId: channelId,
      actions: bundledActions,
    };
  }
  const plugin = catalog ? undefined : getChannelPlugin(channelId);
  const actions = plugin && (plugin.actions ?? createConfiguredMessageToolDiscoveryAdapter(plugin));
  return actions ? { pluginId: channelId, actions } : null;
}

export function resolveConfiguredOutboundMessageToolDiscoveryAdapter(
  channel: string,
  preparedMessageToolCatalog?: PreparedMessageToolCatalog,
): ChannelMessageToolDiscoveryAdapter | undefined {
  const catalog = preparedMessageToolCatalog ?? getPreparedMessageToolCatalog();
  if (catalog) {
    return catalog.getChannel(channel)?.outboundDiscovery;
  }
  const plugin = getLoadedChannelPlugin(channel);
  return plugin ? createConfiguredMessageToolDiscoveryAdapter(plugin) : undefined;
}

type MessageActionDiscoveryRequest = {
  pluginId: string;
  actions?: ChannelMessageToolDiscoveryAdapter;
  context: ChannelMessageActionDiscoveryContext;
  action?: ChannelMessageActionName;
  includeActions?: boolean;
  includeCapabilities?: boolean;
  includeSchema?: boolean;
};

export type MessageActionDiscoverySteps<T> = Generator<
  MessageActionDiscoveryRequest,
  T,
  ResolvedChannelMessageActionDiscovery
>;

export function runMessageActionDiscovery<T>(steps: MessageActionDiscoverySteps<T>): T {
  let next = steps.next();
  while (!next.done) {
    next = steps.next(resolveMessageActionDiscoveryForPlugin(next.value));
  }
  return next.value;
}

export async function runMessageActionDiscoveryAsync<T>(
  steps: MessageActionDiscoverySteps<T>,
): Promise<T> {
  const descriptions = new Map<
    ChannelMessageToolDiscoveryAdapter,
    {
      cfg: OpenClawConfig;
      contextKey: string;
      described: ChannelMessageToolDiscovery | null | undefined;
    }[]
  >();
  let next = steps.next();
  while (!next.done) {
    const request = next.value;
    const { cfg, ...contextFacts } = request.context;
    const contextKey = JSON.stringify(
      Object.entries(contextFacts)
        .filter(([, value]) => value !== undefined)
        .toSorted(([left], [right]) => left.localeCompare(right)),
    );
    const adapterDescriptions = request.actions ? (descriptions.get(request.actions) ?? []) : [];
    let prepared = adapterDescriptions.find(
      (entry) => entry.cfg === cfg && entry.contextKey === contextKey,
    );
    if (!prepared) {
      prepared = {
        cfg,
        contextKey,
        described: await describeMessageToolAsync(request),
      };
      if (request.actions) {
        adapterDescriptions.push(prepared);
        descriptions.set(request.actions, adapterDescriptions);
      }
    }
    next = steps.next(projectMessageActionDiscovery(request, prepared.described));
  }
  return next.value;
}

function resolveMessageActionDiscoveryForPlugin(
  params: MessageActionDiscoveryRequest,
): ResolvedChannelMessageActionDiscovery {
  const adapter = params.actions;
  const described = adapter
    ? describeMessageToolSafely({
        pluginId: params.pluginId,
        context: params.context,
        actions: adapter,
      })
    : null;
  return projectMessageActionDiscovery(params, described);
}

export async function resolveMessageActionDiscoveryForPluginAsync(
  params: MessageActionDiscoveryRequest,
): Promise<ResolvedChannelMessageActionDiscovery> {
  return projectMessageActionDiscovery(params, await describeMessageToolAsync(params));
}

export async function resolveAccountMessageActions(
  plugin: AnyChannelPlugin,
  params: ChannelMessageActionDiscoveryParams & { accountId: string },
  directOperator: boolean,
): Promise<{
  account: unknown;
  configured: boolean;
  enabled: boolean;
  actions: ChannelMessageActionName[];
}> {
  const { cfg, accountId } = params;
  const account = await resolveChannelAccount({ plugin, cfg, accountId });
  const enabled =
    isAccountEnabled(cfg.channels?.[plugin.id]) &&
    resolveChannelAccountEnabled({ plugin, account, cfg });
  const configured =
    account != null && (await readChannelAccountConfigured({ plugin, account, cfg }));
  const status = { account, enabled, configured };
  if (!enabled || !configured) {
    return { ...status, actions: [] };
  }
  const context = createMessageActionDiscoveryContext(params);
  const { actions } = await resolveMessageActionDiscoveryForPluginAsync({
    pluginId: plugin.id,
    actions: plugin.actions,
    context,
    includeActions: true,
  });
  if (!plugin.actions && hasChannelMessageSender(plugin)) {
    actions.push("send");
  }
  if (directOperator) {
    actions.push(...(plugin.actions?.describeOperatorThreadActions?.(context) ?? []));
  }
  return { ...status, actions };
}

async function describeMessageToolAsync(
  params: MessageActionDiscoveryRequest,
): Promise<ChannelMessageToolDiscovery | null | undefined> {
  if (!params.actions) {
    return null;
  }
  if (!params.actions.describeMessageToolAsync) {
    return describeMessageToolSafely({ ...params, actions: params.actions });
  }
  try {
    return await params.actions.describeMessageToolAsync(params.context);
  } catch (error) {
    reportDiscoveryError(params.pluginId, error);
    return null;
  }
}

function projectMessageActionDiscovery(
  params: MessageActionDiscoveryRequest,
  described: ChannelMessageToolDiscovery | null | undefined,
): ResolvedChannelMessageActionDiscovery {
  const schema = params.includeSchema ? described?.schema : undefined;
  return {
    actions:
      params.includeActions && Array.isArray(described?.actions) ? [...described.actions] : [],
    capabilities:
      params.includeCapabilities && Array.isArray(described?.capabilities)
        ? described.capabilities
        : [],
    schemaContributions: schema ? (Array.isArray(schema) ? schema : [schema]) : [],
    mediaSourceParams: normalizeMessageToolMediaSourceParams(
      described?.mediaSourceParams,
      params.action,
    ),
  };
}

export function* listCrossChannelSchemaSupportedMessageActionsSteps(
  params: ChannelMessageActionDiscoveryParams,
): MessageActionDiscoverySteps<ChannelMessageActionName[]> {
  const resolved = yield* resolveCurrentMessageActionDiscoverySteps(params, {
    includeActions: true,
    includeSchema: true,
  });
  if (!resolved) {
    return [];
  }
  const schemaBlockedActions = new Set<ChannelMessageActionName>();
  for (const contribution of resolved.schemaContributions) {
    if ((contribution.visibility ?? "current-channel") !== "current-channel") {
      continue;
    }
    if (!Object.hasOwn(contribution, "actions")) {
      return [];
    }
    const actions = contribution.actions;
    if (!Array.isArray(actions)) {
      return [];
    }
    for (const action of actions) {
      schemaBlockedActions.add(action);
    }
  }
  return resolved.actions.filter((action) => !schemaBlockedActions.has(action));
}

const MAX_COMBINED_FIELD_HELP_LENGTH = 512;

function plainStringHelp(schema: TSchema) {
  return Type.IsString(schema) &&
    !Type.IsRefine(schema) &&
    !Type.IsCodec(schema) &&
    "description" in schema &&
    typeof schema.description === "string" &&
    Object.keys(schema).every((key) => key === "type" || key === "description")
    ? schema.description
    : undefined;
}

function mergeToolSchemaProperties(
  target: Record<string, TSchema>,
  owners: Map<string, string | null>,
  pluginId: string,
  { actions, properties }: ChannelMessageToolSchemaContribution,
) {
  for (const [name, schema] of Object.entries(properties ?? {})) {
    const existing = target[name];
    if (!existing) {
      target[name] = Type.IsOptional(schema) ? schema : Type.Optional(schema);
      if (actions) {
        owners.set(name, actions.length ? pluginId : null);
      }
      continue;
    }
    const owner = owners.get(name);
    if (
      !actions ||
      owner === undefined ||
      (actions.length > 0 && owner !== null && owner !== pluginId)
    ) {
      continue;
    }
    if (owner === null && actions.length > 0) {
      owners.set(name, pluginId);
    }
    const first = plainStringHelp(existing);
    const next = plainStringHelp(schema);
    if (
      first &&
      next &&
      first !== next &&
      first.length + next.length < MAX_COMBINED_FIELD_HELP_LENGTH
    ) {
      target[name] = Type.With(existing, { description: first + " " + next });
    }
  }
}

type ChannelMessageToolSchemaParams = ChannelMessageActionDiscoveryParams & {
  channels?: readonly { id: string; actions?: ChannelMessageToolDiscoveryAdapter }[];
  advertisedActions?: readonly string[];
  resolveAccountIdForChannel?: (
    channel: string,
    contextualAccountId: ChannelMessageActionDiscoveryInput["accountId"],
  ) => ChannelMessageActionDiscoveryInput["accountId"];
};

export function* resolveChannelMessageToolSchemaPropertiesSteps(
  params: ChannelMessageToolSchemaParams,
): MessageActionDiscoverySteps<Record<string, TSchema>> {
  const properties: Record<string, TSchema> = {};
  const currentChannel = resolveMessageActionDiscoveryChannelId(params.channel);
  const discoveryBase = createMessageActionDiscoveryContext(params);
  const contextForPlugin = (pluginId: string) => {
    const contextualAccountId =
      !currentChannel || resolveMessageActionDiscoveryChannelId(pluginId) === currentChannel
        ? params.accountId
        : undefined;
    return {
      ...discoveryBase,
      accountId: params.resolveAccountIdForChannel
        ? params.resolveAccountIdForChannel(pluginId, contextualAccountId)
        : contextualAccountId,
    };
  };
  const advertisedActions = params.advertisedActions && new Set(params.advertisedActions);
  const seenPluginIds = new Set<string>();
  const actionOwners = new Map<string, string | null>();
  function* mergePluginSchema(
    pluginId: string,
    actions: ChannelMessageToolDiscoveryAdapter,
  ): MessageActionDiscoverySteps<void> {
    const discovered = yield {
      pluginId,
      actions,
      context: contextForPlugin(pluginId),
      includeSchema: true,
    };
    for (const contribution of discovered.schemaContributions) {
      const visibility = contribution.visibility ?? "current-channel";
      const declaredActions = contribution.actions;
      if (
        advertisedActions &&
        declaredActions?.length &&
        !declaredActions.some((action) => advertisedActions.has(action))
      ) {
        continue;
      }
      if (!currentChannel || visibility === "all-configured" || pluginId === currentChannel) {
        mergeToolSchemaProperties(properties, actionOwners, pluginId, contribution);
      }
    }
  }

  const channels =
    params.channels ?? listMessageActionDiscoveryChannels(params.preparedMessageToolCatalog);
  for (const plugin of channels) {
    if (!isAccountEnabled(params.cfg.channels?.[plugin.id]) || !plugin.actions) {
      continue;
    }
    seenPluginIds.add(plugin.id);
    yield* mergePluginSchema(plugin.id, plugin.actions);
  }
  if (currentChannel && !seenPluginIds.has(currentChannel)) {
    const currentActions = resolveCurrentChannelMessageToolDiscoveryAdapter(
      currentChannel,
      params.preparedMessageToolCatalog,
      params.cfg,
    );
    if (currentActions?.actions) {
      yield* mergePluginSchema(currentActions.pluginId, currentActions.actions);
    }
  }

  return properties;
}

export function* resolveCurrentMessageActionDiscoverySteps(
  params: ChannelMessageToolMediaSourceParamKeyInput,
  selection: {
    includeActions?: boolean;
    includeCapabilities?: boolean;
    includeSchema?: boolean;
  } = {},
): MessageActionDiscoverySteps<ResolvedChannelMessageActionDiscovery | null> {
  const pluginActions = resolveCurrentChannelMessageToolDiscoveryAdapter(
    params.channel,
    params.preparedMessageToolCatalog,
    params.cfg,
  );
  return pluginActions
    ? yield {
        ...pluginActions,
        context: createMessageActionDiscoveryContext(params),
        action: params.action,
        ...selection,
      }
    : null;
}

export async function resolveChannelMessageToolMediaSourceParamKeysAsync(
  params: ChannelMessageToolMediaSourceParamKeyInput,
): Promise<string[]> {
  const discovered = await runMessageActionDiscoveryAsync(
    resolveCurrentMessageActionDiscoverySteps(params),
  );
  return uniqueStrings(discovered?.mediaSourceParams ?? []);
}
