---
summary: "Step-by-step guide to building a messaging channel plugin for OpenClaw"
title: "Building channel plugins"
sidebarTitle: "Channel Plugins"
read_when:
  - You are building a new messaging channel plugin
  - You want to connect OpenClaw to a messaging platform
  - You need to understand the ChannelPlugin adapter surface
---

This guide builds a channel plugin that connects OpenClaw to a messaging
platform: DM security, pairing, reply threading, and outbound messaging.

<Info>
  New to OpenClaw plugins? Read [Getting Started](/plugins/building-plugins)
  first for package structure and manifest setup.
</Info>

## What your plugin owns

Channel plugins do not implement send/edit/react tools; core provides one
shared `message` tool. Your plugin owns:

- **Config** - account resolution and setup wizard
- **Security** - DM policy and allowlists
- **Pairing** - DM approval flow
- **Session grammar** - how provider-specific conversation ids map to base
  chats, thread ids, and parent fallbacks
- **Outbound** - sending text, media, and polls to the platform
- **Threading** - how replies are threaded
- **Heartbeat typing** - optional typing/busy signals for heartbeat delivery
  targets
- **Formatting contract** - optional `agentPrompt.inboundFormattingHints`,
  resolved per delivering account. Despite its name, core gives it to every
  OpenClaw agent turn whose visible text reaches the channel: replies,
  heartbeats, cron announces, subagent announces, and cron runs without a
  reply route that can send with the `message` tool (for example
  `delivery.mode: "none"`). Such a run uses the message tool's default
  channel: its current channel, or the only configured channel. A `message`
  tool send to another channel does not get that channel's rules, and external
  ACP agents do not receive it. Keep all formatting rules in this one hook.
- **Message guidance** - `agentPrompt.messageToolHints` supplies account-scoped
  instructions. Set `agentPrompt.customInlineButtonHint: true` when the channel
  owns inline-button guidance; core then omits its generic callback example and
  capability-configuration hint. Return no button instructions when the account
  has buttons disabled. The flag defaults to `false`.
- **Question input** - declare `agentPrompt.questionInputMode: "buttons"` only
  when your channel supports native `ask_user` controls. Core resolves this from
  the inbound channel when preparing the conversation's tool capabilities;
  omission keeps `ask_user` out of the tool catalog so the agent asks in plain text.

Core owns the shared message tool, prompt wiring, the outer session-key shape,
generic `:thread:` bookkeeping, and dispatch. For configured agent group
threads, core also owns participant selection, follow-up rounds, and turn
budgets. Keep those policies out of channel adapters.

Core also owns model-picker product actions. A channel that renders a
`ModelPickerAction` declares its `ModelPickerCapabilityProfile`, then encodes
the typed action in a transport-private authenticated callback envelope. Keep
approval, command, URL, web-app, question, callback, and model-picker actions
distinguishable until that encoding boundary; never infer picker intent from a
raw callback string. Actor and source-message checks remain channel-owned.

## Native mention display

A channel can provide `mentions.readDisplayMentions(text)` for native user references.
Return ordered, non-overlapping UTF-16 `start`/`end` ranges, the channel's canonical `senderId`, and an optional
`fallbackLabel` already present in the source text. Include the whole native
ID/name form in the range so it can be displayed as one name. Keep this parser
pure: the Gateway resolves verified profile links using the captured channel
and account, and applies the reader's existing session and profile-visibility
policy. References inside Markdown code remain literal.

This is a read-time display projection, not a recipient selection. It does not
rewrite stored/model text, change routing or authorization, or create mention
notifications. Missing source scope stays unchanged; an unlinked or invisible
profile uses only the source fallback, or keeps the raw ID if none is available.

## Renewing queued ingress access

Use `childSessionPublication: { assertCurrent, prepare }` to renew source
authorization once when an ingress turn starts, including queued user requests
and room events.
Despite the field's name, omitting `audience` permits ordinary run admission
without granting public child sessions. `prepare` reacquires current channel
policy and returns `null` when access was removed. The host records the refusal
for the session owner and drops the request without a model call or a channel
reply; operational failures instead produce a retryable access-verification
error. A started ordinary turn may finish after access changes. Its returned
assertion should retain cancellation, not recheck channel access throughout
the run.

## Opted-in public child sessions

The same ingress intent additionally grants child publication for a
`user_request` when it supplies `audience: "public"`. Supply that audience only
after explicit operator opt-in and provider-native proof that the entire
supplied context is public. Missing or unknown audience metadata never grants
publication. For public publication,
`assertCurrent` synchronously rechecks account policy and the live ingress
owner; never derive this field from message text, stored permalinks, or model
arguments. The ordinary decision-only resolver does not grant authority.

For mutable source policy, the intent may also supply
`prepare: async () => assertCurrent`. The host invokes it once at run admission
and retains the returned synchronous guard for child publication. The channel
must reacquire current authorization and routing with bounded retries and return
`null` if the prepared prompt's route, access tier, or public-context proof is no
longer valid. This drops the turn without trying another model or publishing a
generic model-failure reply. Throw operational failures instead; these stop model
fallback but produce a retryable access-verification error. Preparation cannot
renew an already admitted run; public child publication retains its existing
use-time checks.

An exact host resolver-to-context handoff binds the intent to one admitted
run. Only its fresh immediate isolated visible children can receive public
grants, in their creation commits before launch. Private/draft, incognito, existing,
forked, retargeted, and descendant sessions do not qualify. The intent cannot
be serialized for future turns or transport fallback. This does not grant
creator/admin authority or change Team collaboration permissions. Consumers
of `onVisibleWorkSessions` may use `publicRead: true` as the creation receipt;
a normalized URL alone is not proof of anonymous access.

The host awaits `onVisibleWorkSessions(sessions, creation)` for fresh visible
children before their first turn starts, so a channel can persist session-scoped
origin context before prompt assembly. The optional second argument supplies
`creation.createdSessionKey` even when there is no public Gateway origin or the
Control UI is disabled; in that case `sessions` is empty. Existing one-argument
consumers still receive only usable URL descriptors. The callback may receive the
same child again when the parent turn settles; make writes idempotent by child
session key. Only immediate children of that turn are reported. Return a Promise
when initialization must finish before the child runs.

## Walkthrough

<Steps>
  <a id="step-1-package-and-manifest"></a>
  <Step title="Package and manifest">
    Create the standard plugin files. The `channels` field in
    `openclaw.plugin.json` (not a `kind` field) is what marks a manifest as
    owning a channel. For the full package-metadata surface, see
    [Plugin Setup and Config](/plugins/sdk-setup#openclaw-channel):

    <CodeGroup>
    ```json package.json
    {
      "name": "@myorg/openclaw-acme-chat",
      "version": "1.0.0",
      "type": "module",
      "openclaw": {
        "extensions": ["./index.ts"],
        "setupEntry": "./setup-entry.ts",
        "channel": {
          "id": "acme-chat",
          "label": "Acme Chat",
          "blurb": "Connect OpenClaw to Acme Chat."
        }
      }
    }
    ```

    ```json openclaw.plugin.json
    {
      "id": "acme-chat",
      "channels": ["acme-chat"],
      "name": "Acme Chat",
      "description": "Acme Chat channel plugin",
      "configSchema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "channelConfigs": {
        "acme-chat": {
          "schema": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "token": { "type": "string" },
              "allowFrom": {
                "type": "array",
                "items": { "type": "string" }
              }
            }
          },
          "uiHints": {
            "token": {
              "label": "Bot token",
              "sensitive": true
            }
          }
        }
      }
    }
    ```
    </CodeGroup>

    `configSchema` validates `plugins.entries.acme-chat.config`. Use it for
    plugin-owned settings that are not the channel account config.
    `channelConfigs.acme-chat.schema` validates `channels.acme-chat` and is the
    cold-path source used by config schema, setup, and UI surfaces before the
    plugin runtime loads. See [Plugin manifest](/plugins/manifest) for the full
    top-level field reference.

  </Step>

  <Step title="Build the channel plugin object">
    The `ChannelPlugin` interface has many optional adapter surfaces. Start with
    the minimum - `id`, `config`, and `setup` - and add adapters as you need
    them. `createChatChannelPlugin` defaults omitted capabilities to direct
    messages; declare `capabilities.chatTypes` when the channel supports more.
    Set `capabilities.reactions` when the channel supports reactions. Channels
    limited to one bot reaction per message set `capabilities.reactionSlots` to
    `"single"`; `"multiple"` or omission means independent emoji. When a Control UI
    reaction is removed from a single-slot channel, the mirror restores the newest
    remaining emoji or clears the slot when none remain.

    `config.inspectAccount` is synchronous and returns metadata
    for read-only diagnostics, including disabled or configured-but-unavailable
    accounts. Return `enabled`, `configured`, and applicable credential status
    fields without requiring secret resolution. Its result is not a resolved
    account: operational hooks such as checks and account status builders receive
    `config.resolveAccountAsync` or `config.resolveAccount` results instead.
    Diagnostics expose only status-safe fields from the inspection result.
    Include the same account enablement and configuration decisions used by the
    runtime, including duplicate-account suppression. If `configured` is omitted,
    diagnostics use a recorded Gateway value when available; otherwise they report
    that configuration status is unavailable.
    Ordinary `channels.status` reads combine this metadata with the lifecycle's
    recorded account status. Publish changing health and provider details through
    `setStatus`; account snapshot and channel summary hooks run only for explicit
    live checks on this RPC. All live hooks share a per-channel deadline. They
    should also honor their supplied timeout because timing out the RPC cannot
    cancel an already-running plugin operation.
    Selection before secret redemption also reads this metadata directly. Directory
    auto-selection requires `configured: true`; callers can still select the channel
    explicitly when configuration status is unknown.

    Operational account reads can be asynchronous. Define
    `config.resolveAccountAsync(cfg, accountId)` when account resolution reads
    durable credentials, and `config.hasConfiguredStateAsync({ cfg, env })` for
    the matching operational configured-state check. Use
    `config.describeAccountAsync(account, cfg)` for state-backed account summaries,
    `config.resolveAllowFromAsync({ cfg, accountId })` for stored allowlists, and
    `security.resolveDmPolicyAsync({ cfg, accountId, account })` for stored DM policy.
    These optional callbacks return a Promise of the same result as their
    synchronous counterparts. Core awaits the async hook whenever it is present;
    neither a rejection nor an empty result retries the synchronous hook. Keep
    synchronous signatures for older hosts and external consumers, and forward
    async hooks through any adapter that wraps the channel.

    Prepare current credentials for each operation, and revalidate live authority
    after awaited preparation before any side effect. Account objects and registry
    generations are not credential caches. Read-only `inspectAccount` and
    config-only bootstrap activation remain separate; persisted credentials alone
    do not enable a channel.

    `gateway.loginWithQrStart` receives an optional
    `assertCredentialPersistenceCurrent()` callback. Retain it with the QR login
    and invoke it immediately before credential writes, including deferred writes
    after the RPC returns. It throws when the Gateway's account configuration or
    plugin lifetime changes. Compose it with the plugin's own active-login guard;
    do not replace that guard or tie QR lifetime to the initiating RPC. Omitted
    account IDs retain plugin-specific single-account profile selection; the
    Gateway rejects omission when multiple accounts are configured.

    Create `src/channel.ts`:

    ```typescript src/channel.ts
    import {
      createChatChannelPlugin,
      createChannelPluginBase,
    } from "openclaw/plugin-sdk/channel-core";
    import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
    import { acmeChatApi } from "./client.js"; // your platform API client

    type ResolvedAccount = {
      accountId: string | null;
      token: string;
      allowFrom: string[];
      dmPolicy: string | undefined;
    };

    function resolveAccount(
      cfg: OpenClawConfig,
      accountId?: string | null,
    ): ResolvedAccount {
      const section = (cfg.channels as Record<string, any>)?.["acme-chat"];
      const token = section?.token;
      if (!token) throw new Error("acme-chat: token is required");
      return {
        accountId: accountId ?? null,
        token,
        allowFrom: section?.allowFrom ?? [],
        dmPolicy: section?.dmSecurity,
      };
    }

    export const acmeChatPlugin = createChatChannelPlugin<ResolvedAccount>({
      base: createChannelPluginBase({
        id: "acme-chat",
        // Account resolution/inspection belongs on `config`, not `setup`.
        // `setup` covers onboarding writes (applyAccountConfig, validateInput).
        config: {
          listAccountIds: () => ["default"],
          resolveAccount,
          inspectAccount(cfg, accountId) {
            const section =
              (cfg.channels as Record<string, any>)?.["acme-chat"];
            return {
              enabled: Boolean(section?.token),
              configured: Boolean(section?.token),
              tokenStatus: section?.token ? "available" : "missing",
            };
          },
        },
        setup: {
          applyAccountConfig: ({ cfg, input }) => ({
            ...cfg,
            channels: {
              ...cfg.channels,
              "acme-chat": { ...(cfg.channels as any)?.["acme-chat"], ...input },
            },
          }),
        },
      }),

      // DM security: who can message the bot
      security: {
        dm: {
          channelKey: "acme-chat",
          resolvePolicy: (account) => account.dmPolicy,
          resolveAllowFrom: (account) => account.allowFrom,
          defaultPolicy: "allowlist",
        },
      },

      // Pairing: approval flow for new DM contacts
      pairing: {
        text: {
          idLabel: "Acme Chat username",
          message: "Send this code to verify your identity:",
          notify: async ({ target, code }) => {
            await acmeChatApi.sendDm(target, `Pairing code: ${code}`);
          },
        },
      },

      // Threading: how replies are delivered
      threading: { topLevelReplyToMode: "reply" },

      // Outbound: send messages to the platform
      outbound: {
        attachedResults: {
          channel: "acme-chat",
          sendText: async (params) => {
            const result = await acmeChatApi.sendMessage(
              params.to,
              params.text,
            );
            return { messageId: result.id };
          },
        },
        base: {
          sendMedia: async (params) => {
            await acmeChatApi.sendFile(params.to, params.filePath);
          },
        },
      },
    });
    ```

    For channels that accept both current top-level DM keys and legacy nested keys, use the helpers from `plugin-sdk/channel-config-helpers`: `resolveChannelDmAccess`, `resolveChannelDmPolicy`, `resolveChannelDmAllowFrom`, and `normalizeChannelDmPolicy` keep account-local values ahead of inherited root values. Pair the same resolver with doctor repair through `normalizeLegacyDmAliases` so runtime and migration read the same contract.
    Native approval and owner-delivery adapters use `resolveCommandOwnerEntries({ cfg, channelId, accountId })` from the same subpath before their channel-specific ID normalization. It filters account-qualified `commands.ownerAllowFrom` selectors and preserves existing global selector syntax; it is a configuration projection, not a turn admission. Channels with server-local IDs can use `collectAccountCommandOwnerWarnings({ cfg, channelId, accountIds })` in Doctor to report ambiguous multi-account global grants without changing them.

    For equivalent forms of a native identity, `commands.resolveOwnerComparisonKey` can return an additional, namespaced equality key for a configured command owner or sender. Return no key unless the input’s identity type is known. This key is not used to format config, resolve destinations, or grant ownership from the channel allowlist.

    The scoped, top-level, and hybrid config adapter builders read allowlists and
    default targets from the account returned by `resolveAccount`. To use a
    different, lightweight account shape for these read-only accessors, provide
    `resolveAccessorAccount`; `resolveAllowFrom` and `resolveDefaultTo` then receive
    that projection. A separate accessor type requires its own resolver. The
    builders do not convert a runtime account into another account shape.

    For channel-specific secret activation, `createChannelSecretContract` from
    `openclaw/plugin-sdk/channel-secret-basic-runtime` combines `channelKey`,
    `account`/`channel` registry specs, and a `collect` callback. The callback receives
    `config`, `defaults`, `context`, `channelKey`, `channel`, and the resolved account
    `surface`; it runs only when the channel record exists. Channels that start an implicit
    default alongside named accounts supply `hasImplicitDefaultAccount`, using the same
    credential-readiness rule as account listing. The shared surface then includes that
    default as a consumer of root secrets. Keep field activation rules in `collect`.

    External channel plugins must also publish a lightweight secret-contract
    artifact: `secret-contract-api` (preferred) or `contract-api`, with a `.js`,
    `.mjs`, `.cjs`, `.ts`, `.mts`, or `.cts` extension, in the plugin root or
    `dist/`. Built OpenClaw prefers `dist/`; source runs prefer the root.
    Include the artifact and its dependencies in the published package and declare
    the channel in the plugin manifest's `channels` or `channelConfigs`.

    The loader reads named exports: `secretTargetRegistryEntries` supplies targets
    for `openclaw secrets audit` and secret planning; `collectRuntimeConfigAssignments`
    collects channel SecretRefs during runtime preparation. Export both for full
    support; a default export alone is ignored. Defining `ChannelPlugin.secrets`
    alone does not publish an external contract for these paths.

    ```typescript secret-contract-api.ts
    import { createSimpleChannelSecretContract } from "openclaw/plugin-sdk/channel-secret-basic-runtime";

    const channelSecrets = createSimpleChannelSecretContract({
      channelKey: "acme-chat",
      label: "Acme Chat",
      accountFields: ["token"],
      channelFields: ["token"],
      mode: "account-inheritance",
    });

    export const { secretTargetRegistryEntries, collectRuntimeConfigAssignments } = channelSecrets;
    ```

    Config-backed logout handlers can use `clearAccountFieldsFromConfigSection`
    from `openclaw/plugin-sdk/channel-config-helpers`. Pass `cfg`, `sectionKey`,
    `accountId`, and the plugin-owned `fields` to remove. It returns
    `{ nextConfig, changed, cleared }` without writing config or resolving
    credentials. Root fields clear together only for the exact `default` account
    when at least one value is truthy. Nested fields use `clearAccountEntryFields`
    semantics: an empty account ID selects `accounts.default`, and empty or
    whitespace strings are removed without reporting `cleared` unless
    `markClearedOnFieldPresence: true` is set. Unchanged config retains its object
    identity; cleanup prunes only branches it changes. Keep file-reference
    selection, persistence, environment reporting, and other logout side effects
    in the plugin.

    If a channel intentionally applies stricter DM session routing than the
    global config, expose that behavior through `security.dmRouting` so Doctor
    and security audit resolve the same session owner as runtime. The optional
    `resolveDmScope` callback runs before core route resolution; its context
    includes `cfg`, `accountId`, the resolved `account`, and a `principalId`
    for finite allowlist entries. `resolveDmRoute` receives those fields plus
    the resolved core `route`; it may return `{ sessionKey }` for a shared final
    bucket, `{ kind: "isolated" }` for an unknown peer, or `{ kind: "core" }`
    to preserve core `dmScope` namespace analysis. For wildcard/open policy,
    `principalId` is absent and an undefined result is reported as unverified.
    Diagnostics never invent a peer ID. Keep both callbacks pure and
    import-safe because read-only diagnostics run without channel runtime.

    Channel-specific security diagnostics can use `security.collectWarnings`.
    Legacy string results are warning severity. Return the structured
    `SecurityAuditFinding` shape (`checkId`, `severity`, `title`, `detail`, and
    optional `remediation`) when the producer must declare informational or
    critical severity; the same finding is used by Doctor and the main security
    audit. Use `collectAuditFindings` only for diagnostics that should appear in
    the full security audit but not Doctor.

    <Accordion title="What createChatChannelPlugin does for you">
      Instead of implementing low-level adapter interfaces manually, you pass
      declarative options and the builder composes them:

      | Option | What it wires |
      | --- | --- |
      | `security.dm` | Scoped DM security resolver from config fields |
      | `pairing.text` | Text-based DM pairing flow with code exchange |
      | `threading` | Reply-to-mode resolver (fixed, account-scoped, or custom) |
      | `outbound.attachedResults` | Send functions that return result metadata (message IDs); requires a sibling `channel` id so core can stamp the returned delivery result |

      You can also pass raw adapter objects instead of the declarative options
      if you need full control.

      Raw outbound adapters may define a `chunker(text, limit, ctx)` function.
      The optional `ctx.formatting` carries delivery-time formatting decisions
      such as `maxLinesPerMessage`; apply it before sending so reply threading
      and chunk boundaries are resolved once by shared outbound delivery.
      Send contexts also include `replyToIdSource` (`implicit` or `explicit`)
      when a native reply target was resolved, so payload helpers can preserve
      explicit reply tags without consuming an implicit single-use reply slot.
      The optional `sessionKey` identifies the host-resolved session that produced
      the send, including core-routed and durable sends. It is the source session,
      not a session inferred from the delivery target or its policy. It does not
      identify whether the current turn came from a user or an internal event.

      For payload planning, `openclaw/plugin-sdk/channel-outbound` exports
      `createOutboundPayloadPlan(payloads, context)` for raw reply text, including
      legacy reply/audio tags, `MEDIA:` directives, and optional Markdown-image
      extraction. Use `createStructuredOutboundPayloadPlan(payloads)` only after
      the producer has resolved those controls into explicit payload fields.
      The structured planner does not reinterpret remaining text as delivery
      directives or silence tokens. Downstream automatic-reply silence policy
      still applies, and channels retain their opted-in presentation transforms,
      including Markdown-image extraction. Both operations use
      `projectOutboundPayloadPlanForDelivery(plan)` for their delivery projection.

      A `final` delivery can carry a supplemental notice before the answer.
      Use `isReplyPayloadTerminalContent(payload)` from
      `openclaw/plugin-sdk/reply-payload` when deciding whether to complete a task.
      It excludes reasoning, commentary, and supplemental status or TTS payloads,
      while retaining terminal errors and host-marked command results.
      It classifies the reply lane; it does not check content, sendability, or authority.

      `isHostNoticePayload(payload)` from the same subpath identifies host errors,
      status notices, and metadata-only host diagnostics. Agent-to-agent channels
      can exclude these in `messaging.transformReplyPayload` while still preserving
      run failures through `replyOptions.onAgentRunTerminalOutcome` and their native
      task status. This callback stays bound to the originating request when its
      turn runs as a queued followup; collected turns notify every source's terminal
      observer. Human-facing channels should continue to
      deliver useful host notices.

      A source-owned `onQueuedFollowupReplyBatch` callback can retain the result across
      subagent yields by declaring `ownsCompletion(channel)` and the optional `onYielded(runId)`.
      For a direct or queued turn, the host calls `onYielded(runId)` synchronously once,
      when the original run transfers its reply to the retained batch. The physical
      terminal observer runs afterward. From handoff onward, only the retained batch
      settles the task, even if the original run fails. The same task stays open when
      a successor yields again to wait for another group of registered subagents.
      For collected inputs, the primary source opts in for the group and each source
      receives one terminal batch. The turn's admitted send policy governs its answer.
      A waiting acknowledgment stays out of the result. Forward the source service's
      abort signal through `turnAdoptionLifecycle.abortSignal` to release outstanding custody,
      including queued turns. A plain `abortSignal` detaches when a user turn queues.

      `replyOptions.onFollowupQueueDisposition` reports terminal queue-cap rejection
      (`queue-cap` or `queue-cap-new`) and eviction (`queue-cap-old`) for the original
      source. These messages will not run, so channels should finalize their status
      without waiting for `onAgentRunTerminalOutcome`. Overflow retained for a summary
      remains pending; sources evicted from the summary cap report `queue-cap-old`.

      Durable ingress wrappers must also forward and await
      `turnAdoptionLifecycle.onDropped(reason)` for terminal queue-policy losses.
      The ingress owner records `queue-cap-old` or `queue-cap-new` as the failed
      row's reason, without replay. Keep `onAbandoned` for retryable relinquishment;
      `queue-cap` when all entries are protected still uses that path. Wrappers
      must settle their handoff and source cleanup when either callback completes.
      Spreading the lifecycle while overriding only `onAbandoned` does not intercept
      drops: also wrap `onDropped`, or use the reply lifecycle's `onSettled` for
      shared terminal cleanup. Omitting `onDropped` retains legacy abandonment and
      replay. Policy drops do not send retry-failure notices.

      Use `prepareQueuedOriginReply` to apply channel-specific reply targeting to a queued
      final sent to its origin. Capture the source message’s targeting facts, not its live
      dispatcher. The callback runs after reply-mode filtering and must respect explicit targets.

      A `queuedDeliveryCorrelations` entry stays bound to its source through collect
      batching. Its optional `shouldSuppressReply(payload)` applies before an
      origin-routed send, which bypasses the immediate reply dispatcher. All source
      policies in a collected batch must agree to suppress it; an explicit request
      can therefore retain feedback alongside passive messages. `onReplyDelivered`
      runs only after confirmed origin delivery, so deduplication must not record
      a failed or transport-pending send as delivered.
      Its `begin()` cleanup receives an optional settlement with `visibleReplySent`,
      `failed`, and `completed` after delivery and presentation cleanup finish.
      `completed` identifies successful execution, including deliberate silence;
      cancellation does not count as recovery from an earlier failure.
      `transportPending: true` means delivery remains owned by transport without a
      later callback to this source; clear activity UI without claiming success or failure
      unless `visibleReplySent` or `failed` already proves the outcome.
      An omitted settlement means the attempt deferred, queued a source retry,
      or uses a separate source-owned delivery outcome (such as a Gateway reply batch).
      Use the settlement for delivery-dependent completion UI; an agent's successful
      execution callback can arrive before any reply is sent.

      When cloning a host-supplied reply, use `copyReplyPayloadMetadata(source, clone)`
      from `openclaw/plugin-sdk/reply-payload` to preserve its non-serialized runtime
      metadata. Persisted transcript delivery facts cannot replace that metadata.
      `hasReplyPayloadFinalDeliveryCapture(payload)` from the same subpath identifies
      replies whose confirmed delivery the shared dispatcher will record. Channel
      adapters must skip their own transcript mirror for those replies, including
      fallback sends, while still reporting the delivery outcome normally.

      The shared channel turn lifecycle owns pending-final delivery admission.
      It records direct-send custody immediately before platform I/O, or transfers
      custody to the durable delivery queue. Its reply dispatcher skips the
      intermediate queued claim; terminal settlement and replay suppression remain
      owned by the delivery lifecycle.

      When recovering a payload from earlier source text, apply
      `preserveReplyPayloadMediaSelection(current, recovered)` from
      `openclaw/plugin-sdk/channel-outbound`.
      This retains media and attachment choices changed by delivery modifiers, while
      allowing text and reply intent to recover independently. Unchanged empty media
      does not prevent transcript recovery. With unchanged media, the operation prefers
      current prepared references over their recorded source aliases and retains distinct
      recovered media. It preserves the candidate’s other runtime metadata.
      After recovering or projecting fields on a normalized reply, finish with
      `createStructuredOutboundPayloadPlan` from `openclaw/plugin-sdk/channel-outbound`.
      This preserves literal text and the host's recorded single-use target policy.
      Before filtering media, use `collectReplyMediaEntries(payload, projectedMediaUrls?)`
      from `openclaw/plugin-sdk/channel-outbound` to retain each URL's attachment metadata. Filter those
      entries together so positional names and referenced records stay with their media.
      Entries can also carry `sourceUrls` for references staged by the host. When recording
      delivered media, request entries for only the URLs confirmed accepted by the transport;
      source aliases for removed or unsent media are not delivery evidence.

      A block with `ReplyPayload.textMode: "delta"` carries a disjoint text chunk.
      Preview adapters append it within the current answer lane; omitted `textMode`
      means a replacement snapshot. Never infer this from matching prefixes.
      Finals always replace, and durable sends/transcripts use the payload's own
      `text`, not an accumulated preview. A text-rewriting delivery modifier clears
      delta mode so its replacement remains authoritative. When appending a chunk
      to an existing preview, use `stripReplyPayloadResponsePrefix(payload, text)`
      to remove only the response prefix recorded by normalization; retain the
      decorated text for the first chunk and for independent durable sends.

      Streaming delivery can carry one `OutboundPayloadPlan` through the optional
      `onPreparedBlockReply(plan, context)`, dispatcher `sendPreparedReply(kind, plan)`,
      and adapter `deliverPrepared(plan, info)` operations. Modifiers rebuild that
      plan from the changed payload fields without reinterpreting literal text.
      Channel turn adapters can forward the same plan through
      `deliverPreparedWithProviderMessageSending`, and durable inbound delivery uses
      `deliverStructuredInboundReplyWithMessageSendContext({ ...context, plan })`.
      A prepared or filtered agent registry from the current Gateway publication
      is not a reload successor: ordinary final replies use that Gateway’s live
      channel registry and do not require a handoff callback.
      Both durable inbound helpers accept an optional synchronous
      `prepareRuntimeHandoff(cfg)` callback for final replies after an unrelated
      plugin reload. The channel must reject a changed admitted sender and return
      a config that pins the verified credential for all parts of that delivery.
      Core requires the exact retained channel registration and unchanged channel,
      shared-default, and owning-plugin settings for every successor handoff.
      Channels without this callback deliver with the successor's unchanged
      config; add the callback when the sender credential can change outside
      config (environment, token files, SecretRef values). The callback must not
      persist credentials or change unrelated settings.
      Existing raw callbacks remain supported. An older adapter receives the
      payload through its original callback; it must adopt the prepared operation
      to avoid reparsing literal text in its own normalization code.
    </Accordion>

    <a id="group-tool-policy-adapters"></a>

    ### Conversation tool-policy adapters

    Resolve configured permissions at execution admission. Direct conversations
    use `security.resolveDirectToolPolicy(context)`; shared conversations use
    `groups.resolveToolPolicy(context)`. The host passes current `cfg` and the
    original authenticated account, sender, and conversation facts. Direct
    callbacks receive an explicit `conversationId`; use that value rather than
    inferring a chat from the destination execution session key.
    Resolve through your plugin's existing account/config helpers.

    When the turn runs in a thread, `groupParentId` carries the conversation the
    thread belongs to (the inbound context's `ThreadParentId`). A channel whose
    threads inherit the parent's configuration should prefer an explicit entry
    for `groupId`, then fall back to the `groupParentId` entry.

    Preserve requester facts across delegation, not previously calculated policy.
    A new delegated execution resolves destination policy for the original
    requester; an already admitted execution keeps its prepared policy. Human
    input still waiting for admission uses current configuration when admitted.
    Shared history is unchanged, and delegation may reach a more capable agent
    under its destination authorization.

    `access.toolPolicy` and `MsgContext.ConversationToolPolicy` remain deprecated
    original-request snapshots for external plugins. Migrate configuration-derived
    producers to the adapters above; see the
    [compatibility lifetime](/plugins/sdk-migration/compatibility-policy#channel-prepared-tool-policy).

    A channel that implements `groups.resolveToolPolicy` and supports
    `toolsBySender` must forward the complete `ChannelGroupContext` to its
    shared policy resolver. In particular, honor `senderPolicyMode: "never"`
    by skipping sender-specific overlays at both the matched-group and wildcard
    scopes while still applying the base `tools` policy.

    OpenClaw sets this mode only for trusted non-ingress execution whose sender
    authority was already captured in a server-owned envelope, such as an
    explicitly capped scheduled run. Plugins must not derive the mode from
    inbound metadata, persist it as channel state, or expose it as config. Add
    an adapter test that proves the mode skips a wildcard `toolsBySender` entry
    without dropping the matching base `tools` restriction.

    ### Native plugin command ownership

    Channel plugins that publish provider-native command catalogs should use
    `openclaw/plugin-sdk/plugin-command-runtime`. Create one runtime while
    planning the catalog, merge its candidates with built-in and skill entries,
    and retain the winning candidate object in the registered handler closure.
    A plugin registry replacement drains and restarts loaded channel accounts
    so their handlers, command catalogs, and routes use the new generation.
    Manually stopped accounts stay stopped. Ordinary channel config changes
    still restart only the affected channel or accounts.
    `retainNativeCatalog(provider)` has been deprecated since 2026.9.2 and
    will be removed in the next breaking SDK release; it is retained for
    callers written against 2026.9.1, and existing calls only assert that the
    captured registry generation is still active.
    Call `prepareDispatch(rawArgs)` only on that winner and execute the returned
    dispatch with `dispatch.execute(context)`. Carry an explicit
    `{ kind: "non-plugin" }` decision for retained built-in and skill winners.
    This keeps the advertised command and
    its executable plugin registration on the same registry generation.

    Candidates expose only immutable display/auth/progress metadata plus an
    opaque process-local dispatch. They do not expose handlers, plugin roots,
    or registry rows. Dispatches cannot cross runtime factories or channels,
    and a registry replacement makes new executions return an unavailable
    result instead of rematching command text against the replacement registry.
    A command already admitted before retirement may finish on its captured
    generation. Do not serialize candidates or dispatches; project only their
    display fields into provider API payloads.

  </Step>

  <Step title="Wire the entry point">
    Create `index.ts`:

    ```typescript index.ts
    import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
    import { acmeChatPlugin } from "./src/channel.js";

    export default defineChannelPluginEntry({
      id: "acme-chat",
      name: "Acme Chat",
      description: "Acme Chat channel plugin",
      plugin: acmeChatPlugin,
      registerCliMetadata(api) {
        api.registerCli(
          ({ program }) => {
            program
              .command("acme-chat")
              .description("Acme Chat management");
          },
          {
            descriptors: [
              {
                name: "acme-chat",
                description: "Acme Chat management",
                hasSubcommands: false,
              },
            ],
          },
        );
      },
      registerFull(api) {
        api.registerGatewayMethod(/* ... */);
      },
    });
    ```

    Put channel-owned CLI descriptors in `registerCliMetadata(...)` so OpenClaw
    can show them in root help without activating the full channel runtime,
    while normal full loads still pick up the same descriptors for real command
    registration. Keep `registerFull(...)` for runtime-only work.
    `defineChannelPluginEntry` handles the registration-mode split automatically.
    If `registerFull(...)` registers gateway RPC methods, use a
    plugin-specific prefix. Core admin namespaces (`config.*`,
    `exec.approvals.*`, `wizard.*`, `update.*`) stay reserved and always
    resolve to `operator.admin`. See
    [Entry Points](/plugins/sdk-entrypoints#definechannelpluginentry) for all
    options.

  </Step>

  <Step title="Add a setup entry">
    Create `setup-entry.ts` for lightweight loading during onboarding:

    ```typescript setup-entry.ts
    import { defineSetupPluginEntry } from "openclaw/plugin-sdk/channel-core";
    import { acmeChatPlugin } from "./src/channel.js";

    export default defineSetupPluginEntry(acmeChatPlugin);
    ```

    OpenClaw loads this instead of the full entry when the channel is disabled
    or unconfigured. It avoids pulling in heavy runtime code during setup flows.
    See [Setup and Config](/plugins/sdk-setup#setup-entry) for details.

    Bundled workspace channels that split setup-safe exports into sidecar
    modules can use `defineBundledChannelSetupEntry(...)` from
    `openclaw/plugin-sdk/channel-entry-contract` when they also need an
    explicit setup-time runtime setter.

  </Step>

  <Step title="Handle inbound messages">
    Your plugin needs to receive messages from the platform and forward them to
    OpenClaw. The typical pattern is a webhook that verifies the request and
    dispatches it through your channel's inbound handler:

    ```typescript
    registerFull(api) {
      api.registerHttpRoute({
        path: "/acme-chat/webhook",
        auth: "plugin", // plugin-managed auth (verify signatures yourself)
        handler: async (req, res) => {
          const event = parseWebhookPayload(req);

          // Your inbound handler dispatches the message to OpenClaw.
          // The exact wiring depends on your platform SDK -
          // see a real example in the bundled Microsoft Teams or Google Chat plugin package.
          await handleAcmeChatInbound(api, event);

          res.statusCode = 200;
          res.end("ok");
          return true;
        },
      });
    }
    ```

    <Note>
      Inbound message handling is channel-specific. Each channel plugin owns
      its own inbound pipeline. Look at bundled channel plugins
      (for example the Microsoft Teams or Google Chat plugin package) for real patterns.
    </Note>

    Keep provider-rendered mention labels out of executable command text. The
    `channel-inbound` helpers `createChannelCommandSource`,
    `replaceChannelCommandSource`, `joinChannelCommandSources`, and
    `trimChannelCommandSource` retain the rendered sender text and UTF-16 ranges
    occupied by mention labels. Use `projectChannelCommandText(source)` for
    text-command detection and `message.commandBody`. Pass the same source as
    `channelContext.chat.commandSource` so directive cleanup preserves displayed
    labels and removes only consumed sender syntax. Preserve the channel's
    original normalized invocation as `channelContext.chat.commandInvocationText`
    when a selected text plugin needs its original arguments. Native handlers
    keep their original invocation and carry the source into a continuing agent
    turn. A replacement plugin prompt becomes a new source.

    Direct-message adapters can use `dispatchInboundDirectDm` from
    `openclaw/plugin-sdk/channel-inbound`. Its optional synchronous
    `assertAuthority: () => void` callback carries the channel owner's live
    sender and lifecycle checks through asynchronous preparation. Capture the
    selected account, peer identity, and policy before yielding; the callback
    must check their current authority, not just compare a saved token. On
    current hosts, it runs before session recording,
    at metadata transaction and commit admission, and before agent dispatch.
    Throw to refuse the pending effect. The callback is transient authority;
    never serialize it or replace it with `inboundAccessAuthorized: true`.

    The same callback is available on channel turn plans and prepared turns.
    Direct session-recording callers can pass `assertAuthority`; the metadata
    owner receives it as `assertCommitAllowed` and uses its existing writer
    admission. Metadata failures keep their existing best-effort reporting,
    while the subsequent dispatch check still refuses revoked authority.
    Older hosts may ignore these additive fields: their presence is not
    capability negotiation. The checks after host preparation and at metadata
    commit require a host that implements this contract. Plugins must also
    check live authority at effects they initiate directly, such as notices
    and provider requests.

    Routes registered with `auth: "gateway"` use the Gateway's credential
    checks. Before a handler discloses protected data, performs a mutation, or starts other side effects,
    finish reading and validating its body and waiting for queued work, then call
    `await getPluginRuntimeGatewayRequestScope()?.revalidate?.()` from
    `openclaw/plugin-sdk/plugin-runtime`. The request-scoped capability rechecks
    an admitted device credential or signed Control UI cookie and its original
    scopes through the Gateway auth owner. Cookie checks include expiry, the
    current authentication generation, and the current profile role ceiling.
    An effective role-policy change invalidates an in-flight cookie request, so
    previously prepared data is not disclosed under outdated permissions.
    It writes the standard HTTP 401 error and throws if the grant expired,
    was revoked, rotated, or narrowed. Let the rejection stop the handler; an
    error handler must not replace an already-ended response. The capability
    expires with the HTTP response and is absent for other authentication paths.

    This check authorizes the work about to start. It does not cancel an
    external operation already in progress. Revalidate again before later
    independent mutations, such as saving a published or imported profile after
    relay I/O.

  </Step>

<a id="step-6-test"></a>
<Step title="Test">
Write colocated tests in `src/channel.test.ts`:

    ```typescript src/channel.test.ts
    import { describe, it, expect } from "vitest";
    import { acmeChatPlugin } from "./channel.js";

    describe("acme-chat plugin", () => {
      it("resolves account from config", () => {
        const cfg = {
          channels: {
            "acme-chat": { token: "test-token", allowFrom: ["user1"] },
          },
        } as any;
        const account = acmeChatPlugin.config.resolveAccount(cfg, undefined);
        expect(account.token).toBe("test-token");
      });

      it("inspects account without materializing secrets", () => {
        const cfg = {
          channels: { "acme-chat": { token: "test-token" } },
        } as any;
        const result = acmeChatPlugin.config.inspectAccount!(cfg, undefined);
        expect(result.configured).toBe(true);
        expect(result.tokenStatus).toBe("available");
      });

      it("reports missing config", () => {
        const cfg = { channels: {} } as any;
        const result = acmeChatPlugin.config.inspectAccount!(cfg, undefined);
        expect(result.configured).toBe(false);
      });
    });
    ```

    ```bash
    pnpm test <bundled-plugin-root>/acme-chat/
    ```

    For shared test helpers, see [Testing](/plugins/sdk-testing).

</Step>
</Steps>

## File structure

```text
<bundled-plugin-root>/acme-chat/
├── package.json              # openclaw.channel metadata
├── openclaw.plugin.json      # Manifest with config schema
├── index.ts                  # defineChannelPluginEntry
├── setup-entry.ts            # defineSetupPluginEntry
├── api.ts                    # Public exports (optional)
├── runtime-api.ts            # Internal runtime exports (optional)
└── src/
    ├── channel.ts            # ChannelPlugin via createChatChannelPlugin
    ├── channel.test.ts       # Tests
    ├── client.ts             # Platform API client
    └── runtime.ts            # Runtime store (if needed)
```

## Thread action discovery

`channels capabilities` recognizes the account's advertised `thread-create`,
`thread-list`, `thread-reply`, `topic-edit`, `thread-close`, `thread-reopen`,
`thread-hide` and `thread-unhide` actions. If your adapter uses a
different action for an operation, declare it in `threading.operations`.
Discovery checks each operation against the account's enabled actions.
A reply mode, a binding or a channel's ordinary send action alone cannot
advertise thread support.

Choose `threading.threadAddressing` by how a normal reply affects placement.

- Use `"address"` (the default) when the destination already identifies the
  thread. This includes a parent plus a separate thread ID and a native
  channel that represents the thread. A quoted message alone does not move
  delivery into its own thread.
- Use `"message"` when replying to a message enters its thread. The provider
  can supply the root ID during message lookup.

Keep IDs opaque in core. Validate them using the platform's rules in
`resolveTarget`. Return a complete target when the platform embeds the ID
in the address. For a separate thread field, a plugin can declare the
following route.

```ts
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";

const threading = {
  threadAddressing: "address",
  operations: {
    reply: {
      action: "send",
      resolveTarget({ target, threadId }) {
        if (!threadId) {
          throw new Error("Provide the root message ID with --thread-id.");
        }
        return { target, threadId };
      },
    },
  },
} satisfies NonNullable<ChannelPlugin["threading"]>;
```

Use `action: "thread-reply"` when the plugin has a dedicated reply action.
When the provider implements a thread as a native message reply, declare
`action: "reply"` and return an explicit `messageId`. A reply action alone
does not advertise threading. Keep the
quoted message in `replyTo` separate unless the endpoint uses it as the
thread anchor. Reject conflicting IDs and incomplete
addresses before dispatch. The existing `resolveCliActionRequest` hook still
handles plugin options and channels without a reply declaration. For
creation, `operations.create` selects the advertised action after the hook
has translated the options.

Use `actions.describeOperatorThreadActions` to report enabled administrator operations separately. The Gateway requires `operator.admin` for `thread-delete`. The message tool never exposes that action to agents. A plugin must also verify the operator's confirmation, the complete destination, and the platform's deletion permissions before acting.

### Known threads

If a successful action confirms a thread address, implement
`threading.resolveConfirmedThread({ action, params, result })`. Return a directory
entry with the full destination in `id` and the native thread ID in `threadId`.
For sends, `params.to` and `params.threadId` describe the resolved destination,
including a thread inherited from context. For other actions, `params` contains the
action arguments. Check the provider receipt against the destination and return
`undefined` for partial delivery or when a send falls back to the parent.

The Gateway checks the resulting route for the selected account and agent before
registering it. If registration fails after delivery, the action still succeeds.
Keep the address from the result when you see `threadDiscoveryWarning`. Retrying
a successful action with a new idempotency key can send the message twice.

Use `directory.prepareThreadListing` when the channel can identify threads from an address but the platform cannot return a complete directory. The adapter takes one account and parent. Return candidate directory entries and a synchronous `resolve` function that rejects addresses outside that parent and maps valid conversations to an explicit delivery target and thread ID. Keep native filters and identifiers in the plugin. Return the current thread name from `resolve`. The Gateway stores the address separately so a stale directory name cannot overwrite a session label.

The Gateway resolves each route and inserts authorized missing addresses into the conversation registry without creating sessions. It checks access before pagination. An operator can request a scoped page with `conversations.list` and `threads: { accountId, parent, pageToken? }` alongside `agentId` and `channel`. A partial result may have no more pages.

Open plugin state stores inside `prepareThreadListing` and pass its `assertCurrent` guard to `openKeyedStoreV2`. The Gateway runs the returned callbacks after the plugin call ends. Use the prepared store in `onRegistered` to record successful backfill and in `notice` to claim a reminder for the authenticated operator. The Gateway calls `onRegistered` only after it resolves every in-scope candidate to the expected thread and verifies that the agent can see every address, including those beyond the current page.

When a client sets `threads.notice` to `"show"`, display the returned notice privately. After display, send `"acknowledge"` for the same parent and account without a page token. The Gateway calls `directory.acknowledgeThreadNotice` directly. Open its store with the new request's guard and settle only an existing claim. This keeps retries independent of page changes and provider availability. Model calls stay on the channel's existing conversation read path.

## Delegated context reads

Bundled actions can prove equivalence between provider-native delivery aliases and
the current conversation with
`actions.messageActionTargetAliases[action].matchesCurrentConversationAsync`.
The callback receives `{ args, accountId, toolContext }` and returns
`Promise<boolean>`. The host awaits it only after checking the current provider,
account, and any additional requested targets. External registrations cannot use
this callback to bypass exact-current matching. A successful async match does not
replace live caller or registration authority; the host rechecks those before
dispatch.

Async alias proof requires the selected bundled registration to be loaded.
Liveness checks use its captured owner authority and the loaded registry; they
never discover or load a bundled fallback after the registration is retired.
Normal bundled runtime registration satisfies this requirement. The retained
synchronous path keeps its existing compatibility behavior.

The async callback takes precedence over `matchesCurrentConversation` when both
are present. A false result or rejected promise never falls back to the legacy
callback. The synchronous callback is deprecated for storage-backed matching but
remains supported for older plugins and hosts, with no removal version scheduled.
Keep its return type strictly `boolean`: older hosts treat a returned promise as
truthy rather than awaiting it. Hosts predating the async companion ignore the new
field and use only the synchronous callback. An async-only alias therefore cannot
prove equivalence on those hosts; exact normalized target matching still works.

Verified official installed plugins can delegate supported conversation, metadata, and attachment
reads to provider-owned access checks. Channel-origin requests need server-owned
current provider, account, and conversation context. An authenticated dashboard user
turn can also use those provider-owned checks without native channel context, including
Incognito sessions and fresh messages after reconnect. Ordinary transport loss does not
cancel an already admitted turn. This permission belongs only to that turn; background
work and scheduled jobs keep their separate authorization.
Normal chat, session participation, and tool permissions, along with provider account,
destination, action, and requester policies, remain in force.

Channel-created jobs read through the recorded creator account, even if the provider default changes. For Discord history, a verified Control UI origin uses the scheduled agent’s normal bot route. An unknown origin alone grants nothing. Provider destination and action policies still apply. See [Scheduled tool policy](/automation/cron-jobs/payloads#agent-turn-options).

An adapter lists actions that support the lifetime fence in `actions.readAuthorityActions`.
Its `actions.providerOwnedReadGates` declaration separately identifies the actions
whose admission the provider owns. The host also classifies the action as eligible;
a later host addition does not opt existing adapters into it.
Only host-verified official registrations qualify. Discord supports `read`, `search`,
`reactions`, `list-pins`, `thread-list`, `channel-info`, `permissions`, `member-info`,
`role-info`, `emoji-list`, `channel-list`, `voice-status`, and `event-list`.
Feishu supports `read`, `reactions`, `list-pins`, `member-info`, `channel-info`,
`channel-list`, and configured `sticker-search`.
Matrix supports `read`, `reactions`, `list-pins`, `emoji-list`, `member-info`, and
`channel-info`.
Mattermost supports `read`.
Slack supports `read`, `reactions`, `list-pins`, `member-info`, `emoji-list`, and
`download-file`.
Older external adapters and unverified plugins retain the exact-current-conversation
restriction. These declarations apply only to the listed read actions.

Delegated Slack member info is limited to the current requester on the same account,
and emoji discovery uses the trusted workspace. Neither metadata action requires
a channel target.

Microsoft Teams supports `read`, `search`, `reactions`, `list-pins`, `member-info`,
`channel-info`, and `channel-list` under the [Teams access rules](/channels/msteams/access-control).

Discord's `permissions` action inspects the bot's permissions for an allowed channel.
Guild-wide metadata reads require the requested guild to be allowed by the selected
account's current configuration, with unrestricted or wildcard channel access.
The narrow exception is an active `thread-list` naming a parent `channelId`: the
parent must be allowed and its metadata must confirm the requested guild before
the guild-wide fetch. The result includes only allowed threads under that parent
and member records for those returned threads. An active list without a parent
still requires guild-wide channel access; archived lists keep their channel-scoped path.
Only direct operators receive the filtered-results relaxation for `channel-list`;
delegated `channel-list` callers still require guild-wide channel access.

The transport contract is mandatory for opt-in adapters:

- Capture `captureChannelReadAuthority()` from `openclaw/plugin-sdk/fetch-runtime`
  when submitting each request, before handing it to a shared queue.
- Retain that exact callback through waits and retries; invoke it immediately
  before every provider request, including target lookup requests, after any
  asynchronous DNS or dispatcher preparation.
- An absent callback means this invocation has no additional read-authority
  fence. A thrown error stops the request; do not retry with a new callback.

Bundled transports also capture `captureEffectAuthority()` from
`openclaw/plugin-sdk/fetch-runtime` before handing requests to shared queues.
Use its `run` method to restore that captured scope in a queued continuation.
After asynchronous preparation, call `effect.initiate(() => provider.send(...))`
and run the existing synchronous assertion inside that callback. The owner
releases the interval when the provider call is issued, before its response.
Every retry or separately submitted chunk calls `initiate` again to prepare a
fresh use. A fully prepared synchronous batch, such as Twitch's SDK calls or
IRC's raw lines, acquires one use before its first handoff and submits all parts
inside that callback. Never acquire multiple held uses upfront: the owner's
FIFO waits for the preceding use to release. Library work after the SDK handoff
belongs to the already initiated operation.
Preserve preparation refusals unchanged when nothing was sent. Once a part is
accepted, later refusals, transport failures, and delivery-observer failures
must preserve all accepted receipts in a partial-delivery error, including when
the caller omits its progress callback. Wait for an initiated batch to settle
before reporting its outcome. Apply provider-specific failure normalization only
after entering the SDK or transport call.

The initiation boundary is the call into the provider SDK, CLI runner, or native
transport. OpenClaw finishes its asynchronous preparation before that call and
does not hold the interval while awaiting a provider response. Provider libraries
can still queue, authenticate, encrypt, connect, or retry internally after the
handoff; those windows are part of the initiated operation. Application retries
and separately submitted chunks each acquire a new use.

| Bundled transport                                                             | Initiation handoff                                                                 | Work after handoff                                                |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| A2A, Google Chat, Nextcloud Talk, Tlon, and other shared guarded HTTP callers | Fetch after DNS/proxy preparation                                                  | Fetch implementation and networking                               |
| Buzz and Nostr                                                                | Relay `publish` or `send`                                                          | Relay connection promise, WebSocket buffering, and network I/O    |
| ClickClack, Zalo, Zalo Personal                                               | Each fetch callback after dispatch preparation                                     | Fetch implementation and networking                               |
| Discord                                                                       | Fetch after REST scheduler waits                                                   | Fetch implementation and networking                               |
| Feishu                                                                        | HTTP client method after proxy and dispatch preparation                            | Axios transforms, interceptors, redirects, and networking         |
| iMessage local CLI                                                            | CLI runner call after media/target preparation                                     | Spawn broker, CLI execution, bridge, and Messages delivery        |
| iMessage RPC                                                                  | Write to the selected process's stdin                                              | Pipe buffering, local/SSH CLI, bridge, and Messages delivery      |
| IRC                                                                           | Precomputed raw PRIVMSG batch; explicit outbound JOIN                              | Socket buffering and networking                                   |
| LINE                                                                          | Each message fetch after authorization                                             | Undici and networking                                             |
| Matrix                                                                        | Fetch after DNS, crypto, and dispatch preparation; each redirect reacquires        | Fetch implementation and networking                               |
| Mattermost and SMS                                                            | Shared guarded fetch, or the injected fetch callback                               | Fetch implementation and networking                               |
| Microsoft Teams                                                               | Teams Common middleware calls the SDK's next request operation                     | SDK token/config preparation, interceptors, Axios, and networking |
| QA channel and Synology Chat                                                  | Node HTTP request and body submission                                              | Socket connection, buffering, and networking                      |
| Reef                                                                          | Each relay fetch                                                                   | Fetch implementation and networking                               |
| Signal HTTP/container                                                         | Node HTTP request/body submission or REST fetch                                    | HTTP transport and signal-cli processing                          |
| Signal Unix socket                                                            | Socket write after connecting                                                      | Socket buffering and signal-cli processing                        |
| Slack                                                                         | SDK fetch callback after queue waits                                               | Fetch implementation and networking                               |
| Telegram                                                                      | Each Undici dispatcher submission; injected fetch callback                         | Undici or injected implementation                                 |
| Twitch                                                                        | Precomputed batch of synchronous `ChatClient.say` calls                            | Twurple rate-limit queue, IRC client, and networking              |
| WhatsApp                                                                      | Baileys `sendMessage` after FIFO, or `sendPresenceUpdate`; both recheck the socket | Baileys media/session preparation, encryption, and networking     |

Matrix's client-owned crypto maintenance uses its client lifecycle rather than
retaining a completed message invocation. Its message fetches still acquire their
own current use. Independent owners can restore an explicitly captured scope with
`withEffectAuthority`; an absent scope does not provide message authority.

The host binds the callback to the selected registration and its active lifecycle.
Local message tools and Gateway agent requests retain the originating run and
turn authority. Opted-in bundled reads use the same lifetime fence while keeping
their existing provider-owned admission rules. A bundled artifact or an omitted
scoped registration cannot supply that authority; delegated execution requires
the active registered instance. The host rejects stale
action results and errors after either caller or plugin authority is revoked.
A completed action also closes its captured callbacks. The fence prevents
subsequent requests; it cannot undo a request already sent to the provider. No
configuration switch or plugin-supplied trust field can mint this authority.

Slack attachment downloads retain the originating read authority through URL
refresh, binary transfer, media-store publication, image processing, and final
host completion. The existing media artifact is kept only when the read succeeds.
If completion is rejected, cleanup removes only files created by that operation;
preexisting files, replacements, and shared files are preserved. The source abort
signal also reaches the binary transfer where the caller supplies one.

## Scheduled channel administration

`ChannelMessageActionAdapter` exposes the optional
`writeAuthorityActions?: readonly ChannelMessageActionName[]` declaration through
`openclaw/plugin-sdk/channel-contract`. It identifies write actions whose transport
preserves the host's live request authority. Advertising an action through
`describeMessageTool` or declaring read support does not establish that contract.

The host separately selects eligible actions and requires an active bundled or
loader-verified official registration. A bundled artifact fallback or a plugin's
own trust claim cannot supply registration authority. Discord declares
`writeAuthorityActions: ["channel-edit", "delete", "edit", "pin", "unpin"]`.
Other action names do not gain scheduled access from this declaration.

Scheduled `channel-edit`, including its existing channel and thread edit variants,
accepts trusted operator job authority or the account job's authenticated native
requester. The declaration cannot promote an
account-mode job to operator authority or replace authenticated requester identity
and current sender permission checks.

For native account edits, the host supplies its validated `requesterAccountId`
and `requesterSenderId` with `senderIsOwner: false`. There is no current inbound
conversation to put in `toolContext`. The adapter uses these host-provided facts
for its normal current requester-permission checks; model arguments and the
presence of a handoff callback cannot supply a requester identity. The host keeps
the saved native requester separate from an earlier complete-tool-surface read
origin. Discovery can use both facts to present configured actions, but the native
requester does not establish read access. Jobs without usable native facts receive
reauthorization guidance before the provider is called.

Scheduled `edit`, `delete`, `pin`, and `unpin` support both trusted operator jobs and
account jobs. An account job must use its recorded creator account and a known
creator origin; external origins also bind it to the recorded provider. Its delivery
destination does not supply authority. These actions also require
the adapter's existing `providerOwnedReadGates` declaration and retain its target
checks. Account jobs use delegated target policy; trusted jobs use operator target
policy. The job's current execution policy and `toolsAllow`, account restrictions,
enabled actions, and provider permissions still apply.

The host evaluates current tool policy when each new scheduled message invocation
is admitted, including global, agent, profile, and selected model-provider policy.
Configuration changes govern the next invocation; they do not retroactively
change the configuration of an admitted operation. Revoking or narrowing the job
itself, canceling its run, or ending caller or plugin authority still blocks later
provider requests and retries within that operation.

The host admits channel-name resolution before directory requests and retains
the selected registration through the write. Its preparation read scope closes
before the write starts, so a read completion check cannot discard an accepted
mutation result.

An opted-in adapter must honor the existing
`ChannelMessageActionContext.assertDirectAdapterHandoff` callback:

- Retain the exact host-provided callback through asynchronous preparation,
  permission and target lookups, rate-limit queues, and retries.
- Invoke it synchronously after awaited preparation and immediately before every
  actual provider request, including lookup requests and each retry attempt.
- If it throws, stop that request. Do not suppress the rejection, replace the
  callback, or put the rejected operation into replayable recovery.
- Let a submitted request settle and preserve its outcome, including a confirmed
  mutation when authority expires while awaiting the response. Expired authority
  blocks later requests; it must not cause an accepted mutation to be replayed.

This optional field keeps older adapters source-compatible. An omitted or empty
declaration leaves newly enabled scheduled actions denied. Existing bundled
provider-owned interactive paths keep their admission rules. To support the new
installed-plugin path,
upgrade OpenClaw and the plugin, implement the request and retry checks above,
declare only the covered actions, and load the updated registration. Existing
direct-operator and interactive actions retain their admission rules. Upgrading
the plugin does not grant additional authority to an existing job.

`ChannelMessageActionContext.abortSignal` is the host-owned cancellation for the
originating invocation. Canceling it may drop work that was never issued, such as
a request still waiting in a rate-limit queue or retry backoff. A provider request
already dispatched must still settle and keep its outcome, so an accepted write is
never reported as unsent or replayed.

## Advanced topics

<CardGroup cols={2}>
  <Card title="Threading options" icon="git-branch" href="/plugins/sdk-channel-plugins#what-createchatchannelplugin-does-for-you">
    `threading.topLevelReplyToMode`: fixed, account-scoped, or custom reply modes
  </Card>
  <Card title="Message tool integration" icon="puzzle" href="/plugins/architecture#channel-plugins-and-the-shared-message-tool">
    describeMessageTool and action discovery
  </Card>
  <Card title="Target resolution" icon="crosshair" href="/plugins/architecture-internals#channel-target-resolution">
    inferTargetChatType, looksLikeId, reservedLiterals, resolveTarget
  </Card>
  <Card title="Runtime helpers" icon="settings" href="/plugins/sdk-runtime">
    TTS, STT, media, subagent via api.runtime
  </Card>
  <Card title="Channel inbound API" icon="bolt" href="/plugins/sdk-channel-inbound">
    Shared inbound event lifecycle: ingest, resolve, record, dispatch, finalize
  </Card>
</CardGroup>

<Note>
Some bundled helper interfaces still exist for bundled-plugin maintenance and
compatibility. They are not the recommended pattern for new channel plugins;
prefer the generic channel/setup/reply/runtime subpaths from the common SDK
surface unless you are maintaining that bundled plugin family directly.
</Note>

## Next steps

- [Provider Plugins](/plugins/sdk-provider-plugins) - if your plugin also provides models
- [SDK Overview](/plugins/sdk-overview) - full subpath import reference
- [SDK Testing](/plugins/sdk-testing) - test utilities and contract tests
- [Plugin Manifest](/plugins/manifest) - full manifest schema

## Where each section moved

Every section of the single-page version now lives on this page or on one of
the seven child pages below. The anchors from the single-page version still
resolve here.

### Channel message adapter

[Channel message adapter](/plugins/sdk-channel-plugins/message-adapter) — The `message` adapter surface: live and finalizer capabilities, progress visibility, commentary delivery, and native TTS voice delivery.

- <a id="message-adapter"></a>[Message adapter](/plugins/sdk-channel-plugins/message-adapter#message-adapter)
- <a id="progress-visibility-acceptance"></a>[Progress visibility acceptance](/plugins/sdk-channel-plugins/message-adapter#progress-visibility-acceptance)
- <a id="quiet-progress-presentation"></a>[Quiet progress presentation](/plugins/sdk-channel-plugins/message-adapter#quiet-progress-presentation)
- <a id="quiet-acknowledgement-and-coalesced-progress"></a>[Quiet acknowledgement and coalesced progress](/plugins/sdk-channel-plugins/message-adapter#quiet-acknowledgement-and-coalesced-progress)
- <a id="commentary-delivery-ownership"></a>[Commentary delivery ownership](/plugins/sdk-channel-plugins/message-adapter#commentary-delivery-ownership)
- <a id="tts-voice-delivery"></a>[TTS voice delivery](/plugins/sdk-channel-plugins/message-adapter#tts-voice-delivery)

### Durable channel ingress

[Durable channel ingress](/plugins/sdk-channel-plugins/durable-ingress) — The ingress resolver, durable queue and replay dedupe, transport retention classes, at-least-once side effects, and the reload and restart contract.

- <a id="inbound-ingress-(experimental)"></a><a id="inbound-ingress-experimental"></a>[Inbound ingress (experimental)](/plugins/sdk-channel-plugins/durable-ingress#inbound-ingress-experimental)
- <a id="durable-ingress-and-replay-dedupe"></a>[Durable ingress and replay dedupe](/plugins/sdk-channel-plugins/durable-ingress#durable-ingress-and-replay-dedupe)
- <a id="transport-classes-and-retention"></a>[Transport classes and retention](/plugins/sdk-channel-plugins/durable-ingress#transport-classes-and-retention)
- <a id="at-least-once-side-effects"></a>[At-least-once side effects](/plugins/sdk-channel-plugins/durable-ingress#at-least-once-side-effects)
- <a id="dynamic-policy-publication"></a>[Dynamic policy publication](/plugins/sdk-channel-plugins/durable-ingress#dynamic-policy-publication)
- <a id="account-scoped-restart-contract"></a>[Account-scoped restart contract](/plugins/sdk-channel-plugins/durable-ingress#account-scoped-restart-contract)

### Channel status and media

[Channel status and media](/plugins/sdk-channel-plugins/status-and-media) — Channel runtime status signals plus media limits, hosted media stores, inbound media facts, and native payload shaping.

- <a id="runtime-lifecycle-status"></a>[Runtime lifecycle status](/plugins/sdk-channel-plugins/status-and-media#runtime-lifecycle-status)
- <a id="typing-indicators"></a>[Typing indicators](/plugins/sdk-channel-plugins/status-and-media#typing-indicators)
- <a id="media-source-params"></a>[Media source params](/plugins/sdk-channel-plugins/status-and-media#media-source-params)
- <a id="native-payload-shaping"></a>[Native payload shaping](/plugins/sdk-channel-plugins/status-and-media#native-payload-shaping)

### Channel sessions and bindings

[Channel sessions and bindings](/plugins/sdk-channel-plugins/sessions-and-bindings) — Session conversation grammar, conversation route ownership, and account-scoped conversation binding support.

- <a id="session-conversation-grammar"></a>[Session conversation grammar](/plugins/sdk-channel-plugins/sessions-and-bindings#session-conversation-grammar)
- <a id="conversation-route-ownership"></a>[Conversation route ownership](/plugins/sdk-channel-plugins/sessions-and-bindings#conversation-route-ownership)
- <a id="account-scoped-conversation-binding-support"></a>[Account-scoped conversation binding support](/plugins/sdk-channel-plugins/sessions-and-bindings#account-scoped-conversation-binding-support)

### Channel approvals

[Channel approvals](/plugins/sdk-channel-plugins/approvals) — Approval capabilities, approval auth, payload lifecycle and setup guidance, native approval delivery, and the narrower approval runtime subpaths.

- <a id="approvals-and-channel-capabilities"></a>[Approvals and channel capabilities](/plugins/sdk-channel-plugins/approvals#approvals-and-channel-capabilities)
- <a id="approval-auth"></a>[Approval auth](/plugins/sdk-channel-plugins/approvals#approval-auth)
- <a id="payload-lifecycle-and-setup-guidance"></a>[Payload lifecycle and setup guidance](/plugins/sdk-channel-plugins/approvals#payload-lifecycle-and-setup-guidance)
- <a id="native-approval-delivery"></a>[Native approval delivery](/plugins/sdk-channel-plugins/approvals#native-approval-delivery)
- <a id="narrower-approval-runtime-subpaths"></a>[Narrower approval runtime subpaths](/plugins/sdk-channel-plugins/approvals#narrower-approval-runtime-subpaths)

### Channel setup and config

[Channel setup and config](/plugins/sdk-channel-plugins/setup-and-config) — Setup subpaths, account schemas and inheritance, and the other narrow channel subpaths for config, inbound, targets, and threading.

- <a id="setup-subpaths"></a>[Setup subpaths](/plugins/sdk-channel-plugins/setup-and-config#setup-subpaths)
- <a id="account-schemas-and-inheritance"></a>[Account schemas and inheritance](/plugins/sdk-channel-plugins/setup-and-config#account-schemas-and-inheritance)
- <a id="other-narrow-channel-subpaths"></a>[Other narrow channel subpaths](/plugins/sdk-channel-plugins/setup-and-config#other-narrow-channel-subpaths)

### Channel mention policy

[Channel mention policy](/plugins/sdk-channel-plugins/mention-policy) — Plugin-owned mention evidence gathering plus the shared inbound mention policy evaluation.

- <a id="inbound-mention-policy"></a>[Inbound mention policy](/plugins/sdk-channel-plugins/mention-policy#inbound-mention-policy)

## Related

- [Plugin SDK setup](/plugins/sdk-setup)
- [Building plugins](/plugins/building-plugins)
- [Agent harness plugins](/plugins/sdk-agent-harness)
