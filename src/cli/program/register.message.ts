import {
  parseStrictNonNegativeInteger,
  parseStrictPositiveInteger,
} from "@openclaw/normalization-core/number-coercion";
import { Option, type Command } from "commander";
import { formatDocsLink } from "../../../packages/terminal-core/src/links.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { channelDisabledReason } from "../../channels/account-config-enabled.js";
import { listExplicitlyDisabledChannelIdsForConfig } from "../../channels/config-presence.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import {
  isCliThreadAction,
  resolveCliThreadAction,
  type CliThreadAction,
} from "../../channels/plugins/thread-actions.js";
import { CHANNEL_MESSAGE_ACTION_NAMES } from "../../channels/plugins/types.public.js";
import { parseAccountSelector } from "../../commands/channels/account-selector.js";
import { parseChannelSelector } from "../../commands/channels/channel-selector.js";
import type { messageCommand, MessageSendOwner } from "../../commands/message.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { danger, setVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  CHANNEL_TARGET_DESCRIPTION,
  CHANNEL_TARGETS_DESCRIPTION,
} from "../../infra/outbound/channel-target.js";
import { resolveMessageActionOutcome } from "../../infra/outbound/message-action-contracts.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { withActivatedPluginIds } from "../../plugins/activation-context.js";
import {
  resolveConfiguredChannelPluginIds,
  resolveDiscoverableScopedChannelPluginIds,
} from "../../plugins/channel-plugin-ids.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../../runtime.js";
import { monotonicDeadlineAfter, monotonicNow } from "../../shared/monotonic-time.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../../utils/absolute-deadline.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { runCommandWithRuntime } from "../cli-utils.js";
import { measureCliCommandStartup } from "../command-startup-timing.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { formatHelpExamples } from "../help-format.js";
import type { OwnerRequest } from "../local-state-owner.js";
import { resolveMessageSecretScope, resolveMessageTargetChannel } from "../message-secret-scope.js";
import { requestExitAfterOneShotOutput } from "../one-shot-exit.js";
import type { ProgramContext } from "./context.js";
import { collectOption } from "./helpers.js";
import { applyParentDefaultHelpAction } from "./parent-default-help.js";

const requiredOptions = {
  guild: ["--guild-id <id>", "Guild id"],
  user: ["--user-id <id>", "User id"],
  role: ["--role-id <id>", "Role id"],
  eventName: ["--event-name <name>", "Event name"],
  startTime: ["--start-time <iso>", "Event start time"],
  target: ["-t, --target <dest>", CHANNEL_TARGET_DESCRIPTION],
  messageId: ["--message-id <id>", "Message id"],
  message: ["-m, --message <text>", "Message body"],
} as const;

const GATEWAY_STOP_TIMEOUT_MS = 2500;
type OfflineSendOwner = Extract<MessageSendOwner, { assertCurrent: () => void }>;
type SendRoute = "local" | "gateway-with-local-account" | { allowedChannels: readonly string[] };

async function requestExplicitGateway<R>(
  method: string,
  params: Record<string, unknown>,
): Promise<R> {
  const { callMessageGateway } = await import("../../infra/outbound/message.js");
  return callMessageGateway<R>({ method, params });
}

const STRICT_POSITIVE_INTEGER_OPTIONS = new Map([
  ["pollDurationHours", "--poll-duration-hours"],
  ["pollDurationSeconds", "--poll-duration-seconds"],
  ["limit", "--limit"],
  ["autoArchiveMin", "--auto-archive-min"],
]);
const STRICT_NON_NEGATIVE_INTEGER_OPTIONS = new Map([
  ["durationMin", "--duration-min"],
  ["deleteDays", "--delete-days"],
]);

function validateMessageNumericOptions(opts: Record<string, unknown>): void {
  for (const [options, parse, kind] of [
    [STRICT_POSITIVE_INTEGER_OPTIONS, parseStrictPositiveInteger, "positive"],
    [STRICT_NON_NEGATIVE_INTEGER_OPTIONS, parseStrictNonNegativeInteger, "non-negative"],
  ] as const) {
    for (const [key, flag] of options) {
      if (opts[key] !== undefined && parse(opts[key]) === undefined) {
        throwExpectedCliError(`${flag} must be a ${kind} integer.`);
      }
    }
  }
}

async function runPluginStopHooks(
  registry: PluginRegistry,
  holdsLocalState: boolean,
): Promise<void> {
  const { createHookRunner } = await import("../../plugins/hooks.js");
  const runner = createHookRunner(registry, { logger: createSubsystemLogger("plugins") });
  const stop = () =>
    withPluginRuntimeRegistryScope(registry, () =>
      runner.runGatewayStop({ reason: "cli message action complete" }, {}),
    );
  if (holdsLocalState) {
    await stop();
    return;
  }
  const result = await awaitWithinDeadline(
    stop,
    monotonicDeadlineAfter(GATEWAY_STOP_TIMEOUT_MS),
    monotonicNow,
  );
  if (result === ABSOLUTE_DEADLINE_EXPIRED) {
    defaultRuntime.error(
      danger(`gateway_stop hook exceeded ${GATEWAY_STOP_TIMEOUT_MS}ms; continuing`),
    );
  }
}

function isGatewayOwnedMessageAction(
  action: string,
  scopedChannel: string | undefined,
  args: Record<string, unknown>,
): boolean {
  const messageAction = CHANNEL_MESSAGE_ACTION_NAMES.find((name) => name === action);
  if (!messageAction || !scopedChannel) {
    return false;
  }
  const plugin = getChannelPlugin(scopedChannel);
  const executionMode = plugin?.actions?.resolveExecutionMode?.({
    action: messageAction,
    args,
  });
  return executionMode === "gateway";
}

const readCommandConfig = async () =>
  (
    await (
      await import("../command-config-snapshot.js")
    ).readCommandConfigSnapshot({
      observe: false,
    })
  ).snapshot.config;
function messageRegistryOptions(
  config: Awaited<ReturnType<typeof readCommandConfig>>,
  scopedChannel?: string,
) {
  const discovery = { config, activationSourceConfig: config, env: process.env };
  const pluginIds = scopedChannel
    ? resolveDiscoverableScopedChannelPluginIds({
        ...discovery,
        channelIds: [scopedChannel],
      })
    : resolveConfiguredChannelPluginIds(discovery);
  const activatedConfig = withActivatedPluginIds({ config, pluginIds }) ?? config;
  return {
    config: activatedConfig,
    activationSourceConfig: activatedConfig,
    onlyPluginIds: pluginIds,
    throwOnLoadError: true,
  };
}

async function explicitGatewayConfigured() {
  return (
    Boolean(process.env.OPENCLAW_GATEWAY_URL?.trim()) ||
    Boolean(process.env.OPENCLAW_GATEWAY_PORT?.trim()) ||
    (await import("../../config/gateway-dispatch-config.js")).readGatewayDispatchConfig().gateway
      ?.mode === "remote"
  );
}

async function selectMessageChannel(
  config: Awaited<ReturnType<typeof readCommandConfig>>,
  channel?: string,
) {
  const named = normalizeMessageChannel(channel);
  const disabled = named && channelDisabledReason(config, named);
  if (named && disabled) {
    return { disabled: [named], error: new Error(disabled) };
  }
  const { resolveMessageChannelSelection, NoConfiguredMessageChannelError } =
    await import("../../infra/outbound/channel-selection.js");
  try {
    return await resolveMessageChannelSelection({
      cfg: config,
      channel,
      accountResolution: "read_only",
      allowBootstrap: false,
    });
  } catch (error) {
    if (channel || !(error instanceof NoConfiguredMessageChannelError)) {
      throw error;
    }
    return { disabled: listExplicitlyDisabledChannelIdsForConfig(config), error };
  }
}

async function resolveCliThreadRequest(action: CliThreadAction, args: Record<string, unknown>) {
  const adapt = async (selectedChannel: string, plugin: ReturnType<typeof getChannelPlugin>) => {
    const input = { ...args, channel: selectedChannel };
    if (
      action === "thread-reply" &&
      plugin?.threading?.operations?.reply?.action === "send" &&
      args.threadId !== undefined &&
      !args.replyTo &&
      typeof args.message === "string"
    ) {
      const { prepareMessageSendText } =
        await import("../../infra/outbound/message-action-normalization.js");
      prepareMessageSendText(input);
    }
    const request = resolveCliThreadAction(plugin, action, input);
    return {
      action: request.action,
      args: {
        ...request.args,
        cliThreadRootMessageId: request.rootMessageId,
        channel: selectedChannel,
        ...(args.account ? { account: args.account } : {}),
        ...(args.dryRun === true ? { dryRun: true } : {}),
        ...(args.json === true ? { json: true } : {}),
        ...(args.verbose === true ? { verbose: true } : {}),
      },
    };
  };
  const channel =
    typeof args.channel === "string"
      ? normalizeMessageChannel(args.channel)
      : resolveMessageSecretScope(args).channel;
  const plugin = channel && getChannelPlugin(channel);
  if (channel && plugin) {
    return adapt(plugin.id, plugin);
  }

  const config = await captureRuntimeConfigAsyncReader()();
  const { acquirePluginRegistryForInspection } = await import("../../plugins/loader.js");
  const inspection = await acquirePluginRegistryForInspection(
    messageRegistryOptions(config, channel),
  );
  try {
    return await withPluginRuntimeRegistryScope(inspection.registry, async () => {
      const requestedChannel =
        channel ?? resolveMessageTargetChannel(args.target, inspection.registry);
      const selected = await selectMessageChannel(config, requestedChannel);
      if ("disabled" in selected) {
        const [only] = selected.disabled;
        if (
          action !== "thread-reply" ||
          args.dryRun === true ||
          !only ||
          selected.disabled.length !== 1 ||
          !(await explicitGatewayConfigured())
        ) {
          throw selected.error;
        }
        const request = await adapt(only, getChannelPlugin(only));
        if (request.action !== "send") {
          throw selected.error;
        }
        if (!requestedChannel) {
          const { channel: _adapter, ...unscoped } = request.args;
          return { action: request.action, args: unscoped };
        }
        return request;
      }
      return adapt(selected.channel, selected.plugin);
    });
  } finally {
    await inspection.release();
  }
}

async function resolveCliRequest(requestedAction: string, options: Record<string, unknown>) {
  if (requestedAction === "thread-import") {
    const { resolveThreadImport } = await import("./message/thread-import.js");
    return { action: "thread-list", args: resolveThreadImport(options) };
  }
  const { action, args }: { action: string; args: Record<string, unknown> } = isCliThreadAction(
    requestedAction,
  )
    ? await resolveCliThreadRequest(requestedAction, options)
    : { action: requestedAction, args: options };
  if (action === "send") {
    const { media, ...rest } = args;
    return {
      action,
      args: { ...rest, mediaUrls: typeof media === "string" ? [media] : (media ?? rest.mediaUrls) },
    };
  }
  return { action, args };
}

export function registerMessageCommands(program: Command, ctx: ProgramContext) {
  const message = program
    .command("message")
    .description("Send, read, and manage messages and channel actions")
    .addHelpText(
      "afterAll",
      "Supported actions vary by channel. To list actions for configured channels, run `openclaw channels capabilities`.",
    )
    .addHelpText(
      "after",
      () =>
        `
${theme.heading("Examples:")}
${formatHelpExamples([
  ['openclaw message send --target +15555550123 --message "Hi"', "Send a text message."],
  [
    'openclaw message send --target +15555550123 --message "Hi" --media photo.jpg',
    "Send a message with media.",
  ],
  [
    'openclaw message poll --channel discord --target channel:123 --poll-question "Snack?" --poll-option Pizza --poll-option Sushi',
    "Create a Discord poll.",
  ],
  [
    'openclaw message react --channel discord --target 123 --message-id 456 --emoji "✅"',
    "React to a message.",
  ],
])}

${theme.muted("Docs:")} ${formatDocsLink("/cli/message", "docs.openclaw.ai/cli/message")}`,
    );

  const helpers = {
    withMessageBase: (command: Command, target?: "required") => {
      if (target === "required") {
        command.requiredOption("-t, --target <dest>", CHANNEL_TARGET_DESCRIPTION);
      }
      return command
        .option(
          "--channel <channel>",
          `Channel: ${ctx.messageChannelOptions}`,
          parseChannelSelector,
        )
        .option("--account <id>", "Channel account id (accountId)", parseAccountSelector)
        .option("--json", "Output result as JSON", false)
        .option("--dry-run", "Print payload and skip sending", false)
        .option("--verbose", "Verbose logging", false);
    },

    runMessageAction: async (requestedAction: string, options: Record<string, unknown>) => {
      setVerbose(Boolean(options.verbose));
      let failed = false;
      let result: Awaited<ReturnType<typeof messageCommand>> | undefined;
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          const { action, args: opts } = await resolveCliRequest(requestedAction, options);
          validateMessageNumericOptions(opts);
          if (action === "poll" && opts.pollAnonymous === true && opts.pollPublic === true) {
            throwExpectedCliError("--poll-anonymous and --poll-public are mutually exclusive.");
          }
          const sending = action === "send" && opts.dryRun !== true;
          const explicitGateway = sending && (await explicitGatewayConfigured());
          const { account, ...rest } = opts;
          const commandOptions = {
            ...rest,
            ...(opts.dryRun === true && isCliThreadAction(requestedAction)
              ? { cliThreadAction: requestedAction }
              : {}),
            accountId: typeof account === "string" ? account : rest.accountId,
            action,
          };
          const { channel: scopedChannel } = resolveMessageSecretScope(commandOptions);
          const ensureReady = async (validateConfigOnly: boolean) => {
            await measureCliCommandStartup("config-ready", async () => {
              const { ensureConfigReady } = await import("./config-guard.js");
              await ensureConfigReady({
                runtime: defaultRuntime,
                commandPath: ["message", action],
                suppressDoctorStdout: opts.json === true,
                validateConfigOnly,
                measure: (stage, runCheck) => measureCliCommandStartup(stage, runCheck),
              });
            });
          };
          let explicitConfig: Awaited<ReturnType<typeof readCommandConfig>> | undefined;
          let sendRoute: SendRoute = "local";
          if (explicitGateway) {
            await ensureReady(true);
            explicitConfig = await readCommandConfig();
            const config = explicitConfig;
            const { acquirePluginRegistryForInspection } = await import("../../plugins/loader.js");
            const inspection = await acquirePluginRegistryForInspection(
              messageRegistryOptions(config, scopedChannel),
            );
            try {
              sendRoute = await withPluginRuntimeRegistryScope(
                inspection.registry,
                async (): Promise<SendRoute> => {
                  const channel = typeof opts.channel === "string" ? opts.channel : scopedChannel;
                  const delegates = (plugin: ReturnType<typeof getChannelPlugin>) =>
                    plugin?.actions?.resolveExecutionMode?.({
                      action: "send",
                      args: commandOptions,
                    }) === "gateway" || plugin?.outbound?.deliveryMode === "gateway";
                  const selection = await selectMessageChannel(config, channel);
                  if (!("disabled" in selection)) {
                    return delegates(selection.plugin) ? "gateway-with-local-account" : "local";
                  }
                  const candidates = selection.disabled;
                  const { hasExplicitMessageGateway } =
                    await import("../../infra/outbound/message-gateway-options.js");
                  if (
                    !candidates.length ||
                    !candidates.every((id) => delegates(getChannelPlugin(id))) ||
                    !(await hasExplicitMessageGateway({ config }))
                  ) {
                    throw selection.error;
                  }
                  return { allowedChannels: candidates };
                },
              );
            } finally {
              await inspection.release();
            }
          }
          const run = async (offlineOwner?: OfflineSendOwner, requestOwner?: OwnerRequest) => {
            const preloadPlugins =
              !requestOwner &&
              (opts.dryRun === true ||
                action === "broadcast" ||
                !isGatewayOwnedMessageAction(action, scopedChannel, commandOptions));
            if (!explicitGateway) {
              await ensureReady(!preloadPlugins);
            }
            const owner = requestOwner
              ? {
                  config: explicitConfig ?? (await readCommandConfig()),
                  requestOwner,
                  ...(typeof sendRoute === "object" ? sendRoute : {}),
                }
              : offlineOwner;
            let pluginRegistry: PluginRegistry | undefined;
            try {
              if (preloadPlugins) {
                const config = explicitConfig ?? (await captureRuntimeConfigAsyncReader()());
                const { loadPluginRegistryHandle } = await import("../../plugins/loader.js");
                pluginRegistry = loadPluginRegistryHandle(
                  messageRegistryOptions(config, scopedChannel),
                );
              }
              const [{ messageCommand }, { createDefaultDeps }] = await Promise.all([
                import("../../commands/message.js"),
                import("../deps.js"),
              ]);
              return await withPluginRuntimeRegistryScope(pluginRegistry, async () => {
                const deps = createDefaultDeps();
                return owner
                  ? await messageCommand(commandOptions, deps, defaultRuntime, owner)
                  : await messageCommand(commandOptions, deps, defaultRuntime);
              });
            } finally {
              if (pluginRegistry && action !== "read") {
                await runPluginStopHooks(pluginRegistry, offlineOwner !== undefined);
              }
            }
          };
          if (sending && sendRoute === "local") {
            const { runWithLocalStateOwner } = await import("../local-state-owner.js");
            result = await runWithLocalStateOwner({
              method: "message send",
              params: {},
              target: "outbound message and session route",
              databaseEngine: "configured",
              scopes: ["operator.write"],
              onForeignOwner: ({ requestOwner }) => run(undefined, requestOwner),
              runLocal: (scope) => run(scope),
            });
          } else if (typeof sendRoute === "object") {
            result = await run(undefined, requestExplicitGateway);
          } else {
            result = await run();
          }
        },
        (err) => {
          failed = true;
          defaultRuntime.error(danger(formatErrorMessage(err)));
        },
      );
      failed ||= result !== undefined && !resolveMessageActionOutcome(result).ok;
      requestExitAfterOneShotOutput(defaultRuntime, failed ? 1 : 0);
    },
  };
  helpers
    .withMessageBase(
      message
        .command("send")
        .description("Send a message")
        .option(
          "-m, --message <text>",
          "Message body (required unless --media or --presentation is set)",
        )
        .requiredOption("-t, --target <dest>", CHANNEL_TARGET_DESCRIPTION)
        .option(
          "--media <path-or-url>",
          "Attach media (image/audio/video/document). Accepts local paths or URLs. Repeat to attach multiple files.",
          collectOption,
        )
        .option(
          "--presentation <json>",
          "Shared presentation payload as JSON (text, context, dividers, charts, tables, buttons, selects)",
        )
        .option("--delivery <json>", "Shared delivery preferences as JSON")
        .option("--pin", "Request that the delivered message be pinned when supported", false)
        .option("--reply-to <id>", "Reply-to message id")
        .option("--thread-id <id>", "Native thread ID for the target conversation, when supported")
        .option("--gif-playback", "Treat video media as GIF playback (WhatsApp only).", false)
        .option(
          "--force-document",
          "Preserve original image bytes on Slack, or send images, GIFs, and videos as documents on Telegram and WhatsApp, to avoid channel compression.",
          false,
        )
        .option(
          "--silent",
          "Send message silently without notification (Telegram + Discord)",
          false,
        ),
    )
    .action((opts) => helpers.runMessageAction("send", opts));
  helpers
    .withMessageBase(
      message.command("broadcast").description("Broadcast a message to multiple targets"),
    )
    .requiredOption("--targets <target...>", CHANNEL_TARGETS_DESCRIPTION)
    .option("--message <text>", "Message to send")
    .option("--media <url>", "Media URL")
    .action((options: Record<string, unknown>) => helpers.runMessageAction("broadcast", options));
  helpers
    .withMessageBase(message.command("poll").description("Send a poll"), "required")
    .requiredOption("--poll-question <text>", "Poll question")
    .option("--poll-option <choice>", "Poll option (repeat 2-12 times)", collectOption, [])
    .option("--poll-multi", "Allow multiple selections", false)
    .option("--poll-duration-hours <n>", "Poll duration in hours (Discord)")
    .option("--poll-duration-seconds <n>", "Poll duration in seconds (Telegram; 5-604800)")
    .option("--poll-anonymous", "Send an anonymous poll (Telegram)", false)
    .option("--poll-public", "Send a non-anonymous poll (Telegram)", false)
    .option("-m, --message <text>", "Optional message body")
    .option(
      "--silent",
      "Send poll silently without notification (Telegram + Discord where supported)",
      false,
    )
    .option("--thread-id <id>", "Native thread ID for channels that support polls in threads")
    .action((opts) => helpers.runMessageAction("poll", opts));
  helpers
    .withMessageBase(message.command("react").description("Add or remove a reaction"), "required")
    .requiredOption("--message-id <id>", "Message id")
    .option("--emoji <emoji>", "Emoji for reactions")
    .option("--remove", "Remove reaction", false)
    .option("--participant <id>", "WhatsApp reaction participant")
    .option("--from-me", "WhatsApp reaction fromMe", false)
    .option("--target-author <id>", "Signal reaction target author (uuid or phone)")
    .option("--target-author-uuid <uuid>", "Signal reaction target author uuid")
    .action((opts) => helpers.runMessageAction("react", opts));

  helpers
    .withMessageBase(
      message.command("reactions").description("List reactions on a message"),
      "required",
    )
    .requiredOption("--message-id <id>", "Message id")
    .option("--limit <n>", "Result limit")
    .action((opts) => helpers.runMessageAction("reactions", opts));
  helpers
    .withMessageBase(message.command("read").description("Read recent messages"), "required")
    .option("--limit <n>", "Result limit")
    .option("--message-id <id>", "Read a specific message id")
    .option(
      "--before <id>",
      "Read/search before id (Matrix: nextBatch/prevBatch token from a previous read)",
    )
    .option(
      "--after <id>",
      "Read/search after id (Matrix: nextBatch/prevBatch token from a previous read)",
    )
    .option("--around <id>", "Read around id")
    .option("--thread-id <id>", "Thread id (Slack thread timestamp)")
    .addOption(new Option("--include-thread").hideHelp())
    .action((opts) => helpers.runMessageAction("read", opts));

  register(message, "edit", "Edit a message", "edit", ["messageId", "message", "target"]).option(
    "--thread-id <id>",
    "Thread id (Telegram forum thread)",
  );

  register(message, "delete", "Delete a message", "delete", ["messageId", "target"]);
  helpers
    .withMessageBase(message.command("pin").description("Pin a message"), "required")
    .requiredOption("--message-id <id>", "Message id")
    .action((opts) => helpers.runMessageAction("pin", opts));

  helpers
    .withMessageBase(message.command("unpin").description("Unpin a message"), "required")
    .requiredOption("--message-id <id>", "Message id (or pinned message resource id for MSTeams)")
    .option(
      "--pinned-message-id <id>",
      "Pinned message resource id (MSTeams: from pin or list-pins, not the chat message id)",
    )
    .action((opts) => helpers.runMessageAction("unpin", opts));

  helpers
    .withMessageBase(message.command("pins").description("List pinned messages"), "required")
    .option("--limit <n>", "Result limit")
    .action((opts) => helpers.runMessageAction("list-pins", opts));
  helpers
    .withMessageBase(
      message.command("permissions").description("Fetch channel permissions"),
      "required",
    )
    .action((opts) => helpers.runMessageAction("permissions", opts));
  helpers
    .withMessageBase(message.command("search").description("Search messages"))
    .requiredOption("--query <text>", "Search query")
    .option("--guild-id <id>", "Guild id (Discord)")
    .option(
      "--channel-id <id>",
      "Channel id (Discord) or Graph team-id/channel-id (Microsoft Teams)",
    )
    .option("--channel-ids <id>", "Channel id (repeat)", collectOption, [])
    .option("--author-id <id>", "Author id")
    .option("--author-ids <id>", "Author id (repeat)", collectOption, [])
    .option("--limit <n>", "Result limit")
    .action((opts) => helpers.runMessageAction("search", opts));
  const thread = message.command("thread").description("Thread actions");

  helpers
    .withMessageBase(
      thread
        .command("create")
        .description("Create a thread")
        .requiredOption("--thread-name <name>", "Thread name"),
      "required",
    )
    .option("--message-id <id>", "Message id (optional)")
    .option("-m, --message <text>", "Initial thread message text")
    .option("--auto-archive-min <n>", "Thread auto-archive minutes")
    .option("--icon-color <number>", "Topic color (Telegram)")
    .option("--icon-custom-emoji-id <id>", "Topic emoji ID (Telegram)")
    .action((opts) => helpers.runMessageAction("thread-create", opts));

  register(thread, "edit", "Edit a topic", "topic-edit", ["target"])
    .option("--thread-name <name>", "New topic name")
    .option("--icon-custom-emoji-id <id>", "Topic emoji ID, or an empty string to remove it");

  register(thread, "close", "Close a thread", "thread-close", ["target"]);
  register(thread, "reopen", "Reopen a thread", "thread-reopen", ["target"]);
  register(thread, "hide", "Hide a thread", "thread-hide", ["target"]);
  register(thread, "unhide", "Unhide a thread", "thread-unhide", ["target"]);
  register(thread, "delete", "Delete a thread and all its messages permanently", "thread-delete", [
    "target",
  ]).option(
    "--confirm-delete <address>",
    "Confirm deletion of every message using the exact confirmation shown by the Gateway",
  );

  register(
    thread,
    "import",
    "Preview thread addresses by default (omit --dry-run) or add them with --apply",
    "thread-import",
    ["target"],
  )
    .option("--topic <id-or-link>", "Thread ID or topic link (repeatable)", collectOption, [])
    .option("--snapshot <file>", "JSON snapshot for this account and parent")
    .option(
      "--apply",
      "Register the supplied addresses without overwriting existing entries",
      false,
    );

  register(thread, "list", "List threads", "thread-list", [])
    .option("-t, --target <id>", "Parent conversation address")
    .option("--guild-id <id>", "Guild id (Discord)")
    .option("--page-token <token>", "Continue a known thread listing")
    .hook("preAction", (command) => {
      const { target, guildId, pageToken, channelId, includeArchived, before } = command.opts();
      if (!target && !guildId) {
        command.error("Provide --target for a conversation or --guild-id for a Discord server.", {
          code: "commander.missingMandatoryOptionValue",
        });
      }
      if (target && guildId) {
        command.error("Choose either --target or --guild-id.");
      }
      if (guildId && pageToken !== undefined) {
        command.error("Use --page-token with --target. For archived guild threads, use --before.");
      }
      if (target && (channelId !== undefined || includeArchived || before !== undefined)) {
        command.error("Use --channel-id, --include-archived and --before with --guild-id.");
      }
      if (before !== undefined && !includeArchived) {
        command.error("Use --before with --include-archived.");
      }
    })
    .option("--channel-id <id>", "Parent channel id (required with --include-archived)")
    .option(
      "--include-archived",
      "List public archived threads in the parent channel instead of active threads",
      false,
    )
    .option("--before <timestamp>", "ISO 8601 nextBefore value from the previous archived page")
    .option("--limit <n>", "Result limit");

  register(thread, "reply", "Reply in a thread", "thread-reply", ["message", "target"])
    .option("--thread-id <id>", "Native thread ID when the target is the parent conversation")
    .option(
      "--media <path-or-url>",
      "Attach media (image/audio/video/document). Accepts local paths or URLs.",
    )
    .option("--reply-to <id>", "Reply-to message id");
  const emoji = message.command("emoji").description("Emoji actions");

  helpers
    .withMessageBase(emoji.command("list").description("List emojis"))
    .option("--guild-id <id>", "Guild id (Discord)")
    .option("--channel-id <id>", "Chat ID (Telegram)")
    .option("--topic-icons", "List available topic icons (Telegram)")
    .action((opts) => helpers.runMessageAction("emoji-list", opts));

  register(emoji, "upload", "Upload an emoji", "emoji-upload", ["guild"])
    .requiredOption("--emoji-name <name>", "Emoji name")
    .requiredOption("--media <path-or-url>", "Emoji media (path or URL)")
    .option("--role-ids <id>", "Role id (repeat)", collectOption, []);
  const sticker = message.command("sticker").description("Sticker actions");

  helpers
    .withMessageBase(sticker.command("send").description("Send stickers"), "required")
    .requiredOption("--sticker-id <id>", "Sticker id (repeat)", collectOption)
    .option("-m, --message <text>", "Optional message body")
    .action((opts) => helpers.runMessageAction("sticker", opts));

  register(sticker, "upload", "Upload a sticker", "sticker-upload", ["guild"])
    .requiredOption("--sticker-name <name>", "Sticker name")
    .requiredOption("--sticker-desc <text>", "Sticker description")
    .requiredOption("--sticker-tags <tags>", "Sticker tags")
    .requiredOption("--media <path-or-url>", "Sticker media (path or URL)");
  function register(
    parent: Command,
    name: string,
    description: string,
    action: string,
    required: readonly (keyof typeof requiredOptions)[],
  ) {
    const command = parent.command(name).description(description);
    for (const key of required) {
      const [flags, optionDescription] = requiredOptions[key];
      command.requiredOption(flags, optionDescription);
    }
    return helpers
      .withMessageBase(command)
      .action((opts) => helpers.runMessageAction(action, opts));
  }

  const role = message.command("role").description("Role actions");
  register(role, "info", "List roles", "role-info", ["guild"]);
  register(role, "add", "Add role to a member", "role-add", ["guild", "user", "role"]);
  register(role, "remove", "Remove role from a member", "role-remove", ["guild", "user", "role"]);

  const channel = message.command("channel").description("Channel actions");
  helpers
    .withMessageBase(channel.command("info").description("Fetch channel info"), "required")
    .action((opts) => helpers.runMessageAction("channel-info", opts));
  register(channel, "list", "List channels", "channel-list", ["guild"]);

  const member = message.command("member").description("Member actions");
  register(member, "info", "Fetch member info", "member-info", ["user"])
    .option("--guild-id <id>", "Guild id (Discord)")
    .option("--channel-id <id>", "Room id (Matrix) or Graph team-id/channel-id (Microsoft Teams)");

  const voice = message.command("voice").description("Voice actions");
  register(voice, "status", "Fetch voice status", "voice-status", ["guild", "user"]);

  const event = message.command("event").description("Event actions");
  register(event, "list", "List scheduled events", "event-list", ["guild"]);
  register(event, "create", "Create a scheduled event", "event-create", [
    "guild",
    "eventName",
    "startTime",
  ])
    .option("--end-time <iso>", "Event end time")
    .option("--desc <text>", "Event description")
    .option("--channel-id <id>", "Channel id")
    .option("--location <text>", "Event location")
    .option("--event-type <stage|external|voice>", "Event type")
    .option("--image <url>", "Cover image URL or local file path");

  register(message, "timeout", "Timeout a member", "timeout", ["guild", "user"])
    .option("--duration-min <n>", "Timeout duration minutes")
    .option("--until <iso>", "Timeout until")
    .option("--reason <text>", "Moderation reason");

  register(message, "kick", "Kick a member", "kick", ["guild", "user"]).option(
    "--reason <text>",
    "Moderation reason",
  );

  register(message, "ban", "Ban a member", "ban", ["guild", "user"])
    .option("--reason <text>", "Moderation reason")
    .option("--delete-days <n>", "Ban delete message days");

  for (const command of message.commands) {
    if (command.commands.length > 0) {
      applyParentDefaultHelpAction(command);
    }
  }
  applyParentDefaultHelpAction(message);
}
