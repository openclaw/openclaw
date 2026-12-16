/** Registry-bound plugin command selection and execution for native/channel surfaces. */
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { redactToolPayloadTextWithConfig } from "../logging/redact.js";
import type { RegisteredPluginCommand } from "./command-registry-state.js";
import { resolveManifestCommandAliasOwnerInRegistry } from "./manifest-command-aliases.js";
import {
  PLUGIN_COMMAND_DISPATCH,
  type PluginCommandReplyOptions,
} from "./plugin-command-dispatch-contract.js";
import { matchRegisteredPluginCommand, parsePluginInvocation } from "./plugin-command-matcher.js";
import {
  pluginCommandSupportsChannel,
  projectPluginCommandNativeMetadata,
} from "./plugin-command-metadata.js";
import { listRegisteredPluginCommands } from "./plugin-command-registry.js";
import { isPluginRegistryRetired } from "./registry-lifecycle.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";
import type { PluginCommandContext, PluginCommandResult } from "./types.js";

export { PLUGIN_COMMAND_DISPATCH };
export type { PluginCommandReplyOptions };

declare const pluginCommandDispatchBrand: unique symbol;

export type PluginCommandDispatchContext = Readonly<{
  senderId?: string;
  channel: string;
  channelId?: PluginCommandContext["channelId"];
  isAuthorizedSender: boolean;
  senderIsOwner?: boolean;
  assertOwnerCurrent?: () => void;
  gatewayClientScopes?: PluginCommandContext["gatewayClientScopes"];
  /** Host-resolved agent authority for plugin-owned or non-agent-shaped session keys. */
  agentId?: string;
  sessionKey?: PluginCommandContext["sessionKey"];
  sessionId?: PluginCommandContext["sessionId"];
  sessionTarget?: PluginCommandContext["sessionTarget"];
  sessionFile?: PluginCommandContext["sessionFile"];
  authProfileId?: string;
  commandBody: string;
  config: OpenClawConfig;
  from?: PluginCommandContext["from"];
  to?: PluginCommandContext["to"];
  originatingTo?: string;
  accountId?: PluginCommandContext["accountId"];
  messageThreadId?: PluginCommandContext["messageThreadId"];
  threadParentId?: PluginCommandContext["threadParentId"];
  diagnosticsSessions?: PluginCommandContext["diagnosticsSessions"];
  diagnosticsUploadApproved?: PluginCommandContext["diagnosticsUploadApproved"];
  diagnosticsPreviewOnly?: PluginCommandContext["diagnosticsPreviewOnly"];
  diagnosticsPrivateRouted?: PluginCommandContext["diagnosticsPrivateRouted"];
  runtimeContext?: {
    /** Core-only factory; captures the command's admitted manual-pairing authority. */
    createDevicePairing?: (
      assertCurrent: () => void,
    ) => NonNullable<PluginCommandContext["runtimeContext"]>["devicePairingV1"];
    /** Host-only factory, bound to the command invocation before the reader is exposed. */
    createModels?: (params: {
      signal: AbortSignal;
      assertCurrent: () => void;
    }) => NonNullable<PluginCommandContext["runtimeContext"]>["models"];
    /** Core-only factory; requester authority is captured by the dispatch owner. */
    createSubagents?: import("./runtime/native-subagent-context.js").NativeSubagentCommandFactory;
    /** Core-only session mutation bound to the admitted requester and exact target. */
    setPermissionModeV1?: (
      request: Parameters<
        NonNullable<NonNullable<PluginCommandContext["runtimeContext"]>["setPermissionModeV1"]>
      >[0],
      signal: AbortSignal,
    ) => Promise<void>;
    compactCurrent?: (
      signal?: AbortSignal,
      assertOwnerCurrent?: () => void,
    ) => ReturnType<
      NonNullable<NonNullable<PluginCommandContext["runtimeContext"]>["compactCurrent"]>
    >;
  };
}>;

/** Opaque capability bound to one selected command in one registry generation. */
export type PluginCommandDispatch = Readonly<{
  kind: "plugin";
  execute: (context: PluginCommandDispatchContext) => Promise<PluginCommandResult>;
  [pluginCommandDispatchBrand]: true;
}>;

export type PluginCommandCatalogDecision = PluginCommandDispatch | Readonly<{ kind: "non-plugin" }>;

/** The selected command owner decides whether text controls may run beside an active turn. */
export function isActiveRunSafePluginCommand(
  commandBody: string,
  options: { channel: string; provider?: string },
): boolean {
  const registry = getPluginRegistryForContext();
  if (!registry || isPluginRegistryRetired(registry)) {
    return false;
  }
  const match = matchPluginCommandInvocation(createPluginCommandRuntime(), commandBody, options);
  const selected = match ? dispatchSelections.get(match.dispatch) : undefined;
  if (
    !selected ||
    isPluginRegistryRetired(selected.registry) ||
    selected.selection.availability !== "loaded"
  ) {
    return false;
  }
  const policy = selected.selection.command.activeRunSafe;
  return policy === true || (typeof policy === "function" && policy(selected.selection.args ?? ""));
}

/** Internal reply-pipeline view after the opaque catalog decision has been validated. */
export type PluginCommandExecutionReplyOptions = Readonly<{
  [PLUGIN_COMMAND_DISPATCH]?: PluginCommandCatalogDecision;
}>;

export type PluginCommandNativeCandidate = ReturnType<typeof projectPluginCommandNativeMetadata> & {
  readonly prepareDispatch: (rawArgs?: string) => PluginCommandCatalogDecision;
};

type PluginCommandInvocationMatch = Readonly<{
  dispatch: PluginCommandDispatch;
  acceptsArgs: boolean;
  requireAuth: boolean;
  progressMessage?: string;
}>;

export type PluginCommandRuntime = Readonly<{
  listNativeCandidates: (provider: string) => readonly PluginCommandNativeCandidate[];
  /** @deprecated Accounts reload automatically; retained for v2026.9.1 callers until the next breaking SDK. */
  retainNativeCatalog: (provider: string) => void;
}>;

type PluginCommandRuntimeState = Readonly<{
  registry: PluginRegistry;
  commands: readonly RegisteredPluginCommand[];
}>;

type SelectedCommand = {
  registry: PluginRegistry;
  channel: string;
  selection:
    | { availability: "loaded"; command: RegisteredPluginCommand; args?: string }
    | { availability: "manifest-only"; plugin: PluginRecord };
};

const dispatchSelections = new WeakMap<object, SelectedCommand>();
// A channel that runs a dispatch itself hands a continuing result to the reply pipeline by passing
// the same dispatch; the pipeline applies it once instead of running the command a second time.
const continuedDispatches = new WeakMap<PluginCommandDispatch, PluginCommandResult>();

/** True when a command result hands the turn to the agent (`true` or `{ prompt }`). */
export function pluginCommandResultContinuesAgent(result: PluginCommandResult): boolean {
  const continuation: unknown = result.continueAgent;
  return continuation === true || (typeof continuation === "object" && continuation !== null);
}

/**
 * Takes the continuing result a channel already produced for this dispatch, at most once. The
 * handler ran under the channel's authorization; the reply turn re-applies requester
 * authorization with its own current facts before the continuation reaches the agent.
 */
export async function takeContinuedPluginCommandResult(
  dispatch: PluginCommandDispatch,
  context: PluginCommandDispatchContext,
): Promise<PluginCommandResult | undefined> {
  const result = continuedDispatches.get(dispatch);
  if (!result) {
    return undefined;
  }
  continuedDispatches.delete(dispatch);
  const selected = dispatchSelections.get(dispatch);
  if (
    !selected ||
    selected.selection.availability !== "loaded" ||
    selected.channel !== (normalizeOptionalLowercaseString(context.channel) ?? "")
  ) {
    return { ...INVALID_SELECTION_REPLY };
  }
  if (isPluginRegistryRetired(selected.registry)) {
    return { ...RETIRED_SELECTION_REPLY };
  }
  const { resolvePluginCommandAuthorizationRefusal } =
    await import("./plugin-command-execution.js");
  const refusal = resolvePluginCommandAuthorizationRefusal({
    ...context,
    command: selected.selection.command,
  });
  return refusal ? { text: refusal } : result;
}

const runtimeStates = new WeakMap<PluginCommandRuntime, PluginCommandRuntimeState>();

const INVALID_SELECTION_REPLY = {
  text: "⚠️ This command selection is no longer valid. Please try again.",
} as const;
const RETIRED_SELECTION_REPLY = {
  text: "⚠️ This command is no longer available after the plugin registry changed. Please try again.",
} as const;

function createSelectedPluginCommandDispatch(
  state: PluginCommandRuntimeState,
  selection: SelectedCommand["selection"],
  channel: string,
): PluginCommandDispatch {
  const dispatch = Object.freeze({
    kind: "plugin" as const,
    async execute(this: PluginCommandDispatch, context: PluginCommandDispatchContext) {
      if (this !== dispatch) {
        return { ...INVALID_SELECTION_REPLY };
      }
      const result = await executePluginCommandDispatch(dispatch, context);
      if (pluginCommandResultContinuesAgent(result)) {
        continuedDispatches.set(dispatch, result);
      }
      return result;
    },
  }) as PluginCommandDispatch;
  dispatchSelections.set(dispatch, {
    registry: state.registry,
    selection,
    channel: normalizeOptionalLowercaseString(channel) ?? "",
  });
  return dispatch;
}

/** Validates and executes a dispatch carried through the core reply pipeline. */
export async function executePluginCommandDispatch(
  dispatch: PluginCommandDispatch,
  context: PluginCommandDispatchContext,
): Promise<PluginCommandResult> {
  const input = { ...context };
  const selected = dispatchSelections.get(dispatch);
  if (!selected) {
    return { ...INVALID_SELECTION_REPLY };
  }
  if (isPluginRegistryRetired(selected.registry)) {
    return { ...RETIRED_SELECTION_REPLY };
  }
  const channel = normalizeOptionalLowercaseString(input.channel) ?? "";
  if (selected.channel !== channel) {
    return { ...INVALID_SELECTION_REPLY };
  }
  const { selection } = selected;
  if (selection.availability === "manifest-only") {
    if (!input.isAuthorizedSender) {
      return { text: "⚠️ This command requires authorization." };
    }
    // Registration diagnostics may include stacks or secrets; chat gets a bounded summary.
    const reason = truncateUtf16Safe(
      redactToolPayloadTextWithConfig(
        selection.plugin.error?.split(/[\r\n]/, 1)[0]?.trim() || "reason not recorded",
        input.config.logging,
      ),
      240,
    );
    return {
      text: `⚠️ Plugin "${selection.plugin.id}" failed to load: ${reason}. Run \`openclaw doctor\` and check the gateway logs.`,
    };
  }
  const { executeRegisteredPluginCommand } = await import("./plugin-command-execution.js");
  if (isPluginRegistryRetired(selected.registry)) {
    return { ...RETIRED_SELECTION_REPLY };
  }
  return await executeRegisteredPluginCommand(selected.registry, {
    ...input,
    args: selection.args,
    command: selection.command,
  });
}

/** Core-only cron adapter: no ambient completion, agent fallback or chat-error conversion. */
export async function executeScheduledPluginCommandDispatch(
  dispatch: PluginCommandDispatch,
  context: PluginCommandDispatchContext & { abortSignal: AbortSignal },
): Promise<PluginCommandResult> {
  context.abortSignal.throwIfAborted();
  context.assertOwnerCurrent?.();
  const selected = dispatchSelections.get(dispatch);
  if (
    !selected ||
    selected.selection.availability !== "loaded" ||
    isPluginRegistryRetired(selected.registry) ||
    selected.channel !== normalizeOptionalLowercaseString(context.channel) ||
    selected.selection.command.requireAuth !== true ||
    !selected.selection.command.runtimeCapabilities?.includes("subagents")
  ) {
    throw new Error("Scheduled command selection is no longer eligible.");
  }
  const { executeRegisteredPluginCommand } = await import("./plugin-command-execution.js");
  context.abortSignal.throwIfAborted();
  context.assertOwnerCurrent?.();
  return await executeRegisteredPluginCommand(
    selected.registry,
    {
      ...context,
      command: selected.selection.command,
      args: selected.selection.args,
    },
    { abortSignal: context.abortSignal },
  );
}

/** Creates one command runtime bound permanently to the current scoped registry generation. */
export function createPluginCommandRuntime(): PluginCommandRuntime {
  const registry = getPluginRegistryForContext();
  if (!registry) {
    throw new Error("Plugin command runtime requires an active or request-scoped registry.");
  }
  const state: PluginCommandRuntimeState = {
    registry,
    commands: listRegisteredPluginCommands(registry),
  };

  const assertCurrent = () => {
    if (isPluginRegistryRetired(state.registry)) {
      throw new Error("Plugin command runtime is bound to a retired registry generation.");
    }
  };

  const runtime: PluginCommandRuntime = Object.freeze({
    listNativeCandidates(provider: string): readonly PluginCommandNativeCandidate[] {
      assertCurrent();
      const channel = normalizeOptionalLowercaseString(provider) ?? "";
      return Object.freeze(
        state.commands
          .filter((command) => pluginCommandSupportsChannel(command, channel))
          .map((command) => {
            const metadata = projectPluginCommandNativeMetadata(command, channel);
            return Object.freeze({
              ...metadata,
              prepareDispatch(rawArgs?: string): PluginCommandCatalogDecision {
                const args = rawArgs?.trim();
                if (args && !command.acceptsArgs) {
                  return Object.freeze({ kind: "non-plugin" as const });
                }
                return createSelectedPluginCommandDispatch(
                  state,
                  { availability: "loaded", command, args },
                  channel,
                );
              },
            });
          }),
      );
    },
    retainNativeCatalog: assertCurrent,
  });
  runtimeStates.set(runtime, state);
  return runtime;
}

/** Core-only text matcher that returns a dispatch from the same bound runtime. */
export function matchPluginCommandInvocation(
  runtime: PluginCommandRuntime,
  commandBody: string,
  options: { channel: string; provider?: string },
): PluginCommandInvocationMatch | null {
  const state = runtimeStates.get(runtime);
  if (!state) {
    return null;
  }
  if (isPluginRegistryRetired(state.registry)) {
    throw new Error("Plugin command runtime is bound to a retired registry generation.");
  }
  const channel = normalizeOptionalLowercaseString(options.channel) ?? "";
  const provider = normalizeOptionalLowercaseString(options.provider) ?? channel;
  const match = matchRegisteredPluginCommand({
    commands: state.commands,
    commandBody,
    channel,
    aliasScope: { kind: "provider", provider },
  });
  if (!match) {
    const owner = parsePluginInvocation(commandBody)
      ?.keys.map((key) =>
        resolveManifestCommandAliasOwnerInRegistry({
          command: key.slice(1),
          registry: state.registry,
        }),
      )
      .find((candidate) => candidate !== undefined);
    const plugin =
      owner?.kind === "runtime-slash"
        ? state.registry.plugins.find((entry) => entry.id === owner.pluginId)
        : undefined;
    if (plugin?.status !== "error" || !plugin.enabled) {
      return null;
    }
    return {
      dispatch: createSelectedPluginCommandDispatch(
        state,
        { availability: "manifest-only", plugin },
        channel,
      ),
      acceptsArgs: true,
      requireAuth: true,
    };
  }
  const metadata = projectPluginCommandNativeMetadata(match.command, provider);
  return {
    dispatch: createSelectedPluginCommandDispatch(
      state,
      { availability: "loaded", command: match.command, args: match.args },
      channel,
    ),
    acceptsArgs: metadata.acceptsArgs,
    requireAuth: metadata.requireAuth,
    ...(metadata.progressMessage ? { progressMessage: metadata.progressMessage } : {}),
  };
}

/** Core selection uses executable text, while the selected plugin retains its original arguments. */
export function matchPluginCommandInvocationWithOriginal(
  runtime: PluginCommandRuntime,
  commandBody: string,
  originalCommandBody: string,
  options: { channel: string; provider?: string },
): PluginCommandInvocationMatch | null {
  const selected = matchPluginCommandInvocation(runtime, commandBody, options);
  if (!selected || commandBody === originalCommandBody) {
    return selected;
  }
  const original = matchPluginCommandInvocation(runtime, originalCommandBody, options);
  if (!original) {
    return null;
  }
  const left = dispatchSelections.get(selected.dispatch)?.selection;
  const right = dispatchSelections.get(original.dispatch)?.selection;
  return left?.availability === "loaded" && right?.availability === "loaded"
    ? left.command === right.command
      ? original
      : null
    : left?.availability === "manifest-only" &&
        right?.availability === "manifest-only" &&
        left.plugin === right.plugin
      ? original
      : null;
}
