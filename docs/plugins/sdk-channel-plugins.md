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

## Walkthrough

<Steps>
  <a id="step-1-package-and-manifest"></a>
  <Step title="Package and manifest">
    Create the standard plugin files. The `channels` field in
    `openclaw.plugin.json` (not a `kind` field) marks the plugin as owning a
    channel. For all package metadata, see [Plugin Setup and Config](/plugins/sdk-setup#openclaw-channel):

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
              },
              "dmPolicy": { "type": "string" },
              "replyToMode": { "type": "string" }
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

    | Schema | Validates |
    | --- | --- |
    | `configSchema` | `plugins.entries.acme-chat.config`: plugin settings outside the channel account |
    | `channelConfigs.acme-chat.schema` | `channels.acme-chat`: read by config, setup, and UI before the plugin loads |

    See [Plugin manifest](/plugins/manifest) for every top-level field.

  </Step>

  <Step title="Build the channel plugin object">
    Start with the minimum, `id`, `config`, and `setup`, and add adapters as you
    need them.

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
        dmPolicy: section?.dmPolicy,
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

      // Pairing: tell a new DM contact that access was approved
      pairing: {
        text: {
          idLabel: "Acme Chat username",
          message: "Your access has been approved.",
          notify: async ({ id, message }) => {
            await acmeChatApi.sendDm(id, message);
          },
        },
      },

      // Threading: read channels.acme-chat.replyToMode (default "off")
      threading: { topLevelReplyToMode: "acme-chat" },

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
          sendMedia: async (params) => {
            const result = await acmeChatApi.sendFile(
              params.to,
              params.mediaUrl,
            );
            return { messageId: result.id };
          },
        },
        base: { deliveryMode: "direct" },
      },
    });
    ```

    `createChatChannelPlugin` defaults to direct messages. Declare these when they apply:

    | Capability | Set it when |
    | --- | --- |
    | `capabilities.chatTypes` | The channel supports more than direct messages |
    | `capabilities.reactions` | The channel supports reactions |
    | `capabilities.reactionSlots` | `"single"` if the bot gets one reaction per message; `"multiple"` or omitted for independent emoji |

    <Accordion title="What createChatChannelPlugin does for you">
      The builder turns declarative options into adapters. You can pass raw
      adapter objects instead.

      | Option | What it wires |
      | --- | --- |
      | `security.dm` | DM security resolver from config fields |
      | `pairing.text` | Text notice sent when a DM pairing request is approved |
      | `threading` | Reply-to mode: `topLevelReplyToMode` (the channel ID whose `replyToMode` to read), `scopedAccountReplyToMode`, or a custom `resolveReplyToMode` |
      | `outbound.attachedResults` | `sendText`, `sendMedia`, and `sendPoll` functions that return message IDs; needs a sibling `channel` ID |
      | `outbound.base` | Every other outbound field, including the required `deliveryMode` |

      For chunking, reply tags, prepared payloads, and completion callbacks, see
      [Reply delivery](#reply-delivery).
    </Accordion>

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

    - `registerCliMetadata(...)`: CLI descriptors, so root help lists the
      command without loading the channel runtime.
    - `registerFull(...)`: runtime-only work. Give Gateway RPC methods a
      plugin-specific prefix; `config.*`, `exec.approvals.*`, `wizard.*`, and
      `update.*` are reserved and always resolve to `operator.admin`.

    See [Entry Points](/plugins/sdk-entrypoints#definechannelpluginentry) for all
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
    or unconfigured. See [Setup and Config](/plugins/sdk-setup#setup-entry).

  </Step>

  <Step title="Handle inbound messages">
    Receive platform messages, usually through a webhook that verifies the
    request, and dispatch them to OpenClaw:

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

    See [Inbound helpers](#inbound-helpers) for command text, direct messages,
    and Gateway-authenticated routes.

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

## What your plugin owns

Core provides the shared `message` tool, so channel plugins do not implement send, edit, or react tools. Core also handles prompts, session keys, dispatch, and group-thread rules.

Your plugin owns:

| Area             | What you provide                                                         |
| ---------------- | ------------------------------------------------------------------------ |
| Config           | Account resolution and setup wizard                                      |
| Security         | DM policy and allowlists                                                 |
| Pairing          | DM approval flow                                                         |
| Session grammar  | How conversation IDs map to base chats, thread IDs, and parent fallbacks |
| Outbound         | Text, media, and polls                                                   |
| Threading        | How replies are threaded                                                 |
| Heartbeat typing | Optional typing signals for heartbeat targets                            |

Optional `agentPrompt` fields:

| Field                                | Purpose                                                                                                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agentPrompt.inboundFormattingHints` | All formatting rules for the channel, resolved per delivering account                                                                                                                |
| `agentPrompt.messageToolHints`       | Account-scoped instructions for the `message` tool                                                                                                                                   |
| `agentPrompt.customInlineButtonHint` | `true` when the channel supplies its own inline-button guidance; core then omits its generic hints. Default `false`. Return no button instructions when the account has buttons off. |
| `agentPrompt.questionInputMode`      | `"buttons"` only when the channel supports native `ask_user` controls. Without it the agent asks in plain text.                                                                      |

Despite its name, `inboundFormattingHints` applies to every OpenClaw turn whose visible text goes to the channel, including heartbeats and cron runs. A `message` send to a different channel does not get that channel's rules, and external ACP agents never receive them.

A channel that renders a `ModelPickerAction` declares its `ModelPickerCapabilityProfile` and encodes the typed action in an authenticated private callback. Never infer picker intent from a raw callback string. Your channel checks the actor and source message.

## Account and config helpers

### Resolve and inspect accounts

`config.inspectAccount` is synchronous and returns metadata for read-only diagnostics, including for disabled accounts and unavailable credentials. Return `enabled`, `configured`, and credential status fields without resolving secrets, using the same decisions as the runtime. Without `configured`, diagnostics use a recorded Gateway value or report that the status is unavailable. Directory auto-selection needs `configured: true`.

Use the async hooks when a value comes from durable storage. When an async hook exists, core uses it and never falls back to the synchronous one:

| Async hook                                                   | Resolves                                  |
| ------------------------------------------------------------ | ----------------------------------------- |
| `config.resolveAccountAsync(cfg, accountId)`                 | The account, like `config.resolveAccount` |
| `config.hasConfiguredStateAsync({ cfg, env })`               | Whether the channel is configured         |
| `config.describeAccountAsync(account, cfg)`                  | Account summary                           |
| `config.resolveAllowFromAsync({ cfg, accountId })`           | Stored allowlist                          |
| `security.resolveDmPolicyAsync({ cfg, accountId, account })` | Stored DM policy                          |

Keep the synchronous signatures for older hosts, and forward async hooks through any wrapper. Resolve credentials for each operation; do not treat account objects as a credential cache. Saved credentials alone do not enable a channel.

Report changing health through `setStatus`. Account snapshot and summary hooks run on `channels.status` only for explicit live checks. They share one deadline per channel and should honor the timeout they receive.

`gateway.loginWithQrStart` receives an optional `assertCredentialPersistenceCurrent()` callback. Call it immediately before every credential write, including writes after the RPC returns. It throws when the account config or plugin has changed. The Gateway rejects an omitted account ID when several accounts are configured.

### Config helpers

From `openclaw/plugin-sdk/channel-config-helpers`:

| Helper                                                                                                      | Use it for                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveChannelDmAccess`, `resolveChannelDmPolicy`, `resolveChannelDmAllowFrom`, `normalizeChannelDmPolicy` | Channels that accept both top-level and legacy nested DM keys. Account values win over root values.                                                     |
| `normalizeLegacyDmAliases`                                                                                  | The matching doctor repair                                                                                                                              |
| `resolveCommandOwnerEntries({ cfg, channelId, accountId })`                                                 | Command owners for native approval and owner delivery, filtered by account-qualified `commands.ownerAllowFrom`. Apply your ID normalization afterwards. |
| `collectAccountCommandOwnerWarnings({ cfg, channelId, accountIds })`                                        | Doctor warnings about ambiguous global owners on channels with server-local IDs                                                                         |
| `clearAccountFieldsFromConfigSection`                                                                       | Logout: pass `cfg`, `sectionKey`, `accountId`, and `fields`; returns `{ nextConfig, changed, cleared }` without writing                                 |

`clearAccountFieldsFromConfigSection` clears root fields only for the exact `default` account. Blank strings are removed without reporting `cleared` unless `markClearedOnFieldPresence: true` is set. Your plugin still writes the config.

`commands.resolveOwnerComparisonKey` can return an extra namespaced key that makes two forms of one native identity equal. Return nothing unless the identity type is known.

The scoped, top-level, and hybrid config adapter builders read allowlists and default targets from `resolveAccount`. Provide `resolveAccessorAccount` to use a lighter account shape; `resolveAllowFrom` and `resolveDefaultTo` then receive it.

### Channel secrets

External channel plugins must publish a secret-contract file: `secret-contract-api` (preferred) or `contract-api`, with a `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, or `.cts` extension, in the plugin root or `dist/`. Built OpenClaw prefers `dist/`; source runs prefer the root. Include the file in the package and declare the channel in the manifest's `channels` or `channelConfigs`.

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

Export both names; a default export alone is ignored, and `ChannelPlugin.secrets` alone does not publish the contract.

| Export                            | Used by                                      |
| --------------------------------- | -------------------------------------------- |
| `secretTargetRegistryEntries`     | `openclaw secrets audit` and secret planning |
| `collectRuntimeConfigAssignments` | SecretRef collection at runtime              |

For channel-specific activation rules, use `createChannelSecretContract` from the same subpath. It takes `channelKey`, `account`/`channel` registry specs, and a `collect` callback that receives `config`, `defaults`, `context`, `channelKey`, `channel`, and the resolved account `surface`. Supply `hasImplicitDefaultAccount` if the channel starts an implicit default account beside named ones.

### Security diagnostics

If the channel routes DM sessions more strictly than the global config, expose it through `security.dmRouting` so Doctor and the security audit match the runtime. Keep both callbacks pure and import-safe.

| Callback         | Receives                                       | Returns                                                                                                                                  |
| ---------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveDmScope` | `cfg`, `accountId`, `account`, `principalId`   | The DM scope, before core routing                                                                                                        |
| `resolveDmRoute` | The same fields plus the resolved core `route` | `{ sessionKey }` for a shared session, `{ kind: "isolated" }` for an unknown peer, or `{ kind: "core" }` to keep core `dmScope` analysis |

`principalId` is absent for wildcard or open policy; an undefined result is then reported as unverified.

| Hook                       | Appears in                                                                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `security.collectWarnings` | Doctor and the security audit. Strings are warnings; return `SecurityAuditFinding` (`checkId`, `severity`, `title`, `detail`, optional `remediation`) for other severities. |
| `collectAuditFindings`     | The full security audit only                                                                                                                                                |

<a id="group-tool-policy-adapters"></a>

### Conversation tool-policy adapters

| Conversation | Hook                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------ |
| Direct       | `security.resolveDirectToolPolicy(context)`; use its `conversationId`, not the session key |
| Shared       | `groups.resolveToolPolicy(context)`                                                        |

Both receive the current `cfg` and the original account, sender, and conversation. In a thread, `groupParentId` is the parent conversation (from the inbound `ThreadParentId`): if threads inherit its settings, prefer an entry for `groupId`, then `groupParentId`.

If you support `toolsBySender`, pass the complete `ChannelGroupContext` to the shared policy resolver. When `senderPolicyMode` is `"never"`, skip sender overlays in both the matched group and the wildcard, but still apply the base `tools` policy. OpenClaw sets this mode for trusted runs such as capped scheduled jobs. Never derive it from inbound metadata, store it, or expose it as config.

`access.toolPolicy` and `MsgContext.ConversationToolPolicy` are deprecated. Move to these hooks; see the [compatibility lifetime](/plugins/sdk-migration/compatibility-policy#channel-prepared-tool-policy).

<a id="native-plugin-command-ownership"></a>

### Native plugin commands

Channels that publish native command catalogs use `openclaw/plugin-sdk/plugin-command-runtime`:

1. Create one runtime while planning the catalog and merge its candidates with built-in and skill entries.
2. Keep the winning candidate object in the registered handler. Use `{ kind: "non-plugin" }` for built-in and skill winners.
3. On invocation, call `prepareDispatch(rawArgs)` on that winner, then `dispatch.execute(context)`.

Do not serialize candidates or dispatches; send only their display fields to the provider. After a plugin change, running channel accounts restart with the new commands. Manually stopped accounts stay stopped.

`retainNativeCatalog(provider)` is deprecated since 2026.9.2 and will be removed in the next breaking SDK release.

## Inbound helpers

### Command text and mentions

Keep mention labels out of executable command text. The `channel-inbound` helpers `createChannelCommandSource`, `replaceChannelCommandSource`, `joinChannelCommandSources`, and `trimChannelCommandSource` track which UTF-16 ranges are mention labels.

- Use `projectChannelCommandText(source)` for command detection and `message.commandBody`.
- Pass the same source as `channelContext.chat.commandSource`, so displayed labels survive directive cleanup.
- Pass the original normalized invocation as `channelContext.chat.commandInvocationText` for plugins that need the original arguments.

### Native mention display

`mentions.readDisplayMentions(text)` lets the UI show native user references as names. Return ordered, non-overlapping UTF-16 `start`/`end` ranges that cover the whole native form, the canonical `senderId`, and an optional `fallbackLabel` already present in the text. Keep the parser pure.

This changes display only, not stored text, routing, authorization, or notifications.

### Direct messages

`dispatchInboundDirectDm` from `openclaw/plugin-sdk/channel-inbound` takes an optional synchronous `assertAuthority: () => void`. The callback must check that the account, peer identity, and policy still hold now, not compare a saved token. Throw to refuse.

Channel turn plans and prepared turns accept the same callback. Do not replace it with `inboundAccessAuthorized: true`. Older hosts may ignore it. Check access yourself before effects your plugin starts directly, such as notices and provider requests.

### Gateway-authenticated routes

Routes registered with `auth: "gateway"` use the Gateway's credential checks. After you read and validate the body and finish waiting, and before you disclose protected data or change anything, call:

```typescript
await getPluginRuntimeGatewayRequestScope()?.revalidate?.();
```

Import it from `openclaw/plugin-sdk/plugin-runtime`. It checks the credential and its scopes again. If access expired or was revoked or narrowed, it writes HTTP 401 and throws: let the error stop the handler, and do not write another response. Call it again before each later independent mutation. It is absent for other authentication paths and after the response ends.

<a id="renewing-queued-ingress-access"></a>

### Recheck access for queued messages

Use `childSessionPublication: { assertCurrent, prepare }` to check source access again when a queued user request or room event starts. `prepare` reads the current channel policy and routing:

| Result                  | Effect                                                                          |
| ----------------------- | ------------------------------------------------------------------------------- |
| Returns `assertCurrent` | The turn runs. A started ordinary turn may finish even if access changes later. |
| Returns `null`          | Access was removed. The request is dropped with no model call or channel reply. |
| Throws                  | Operational failure. The user gets a retryable access-verification error.       |

<a id="opted-in-public-child-sessions"></a>

### Public child sessions

Add `audience: "public"` to the same intent to let a `user_request` publish its child sessions.

<Warning>
Supply `audience: "public"` only after explicit operator opt-in and provider-native proof that the entire supplied context is public. Never derive it from message text, permalinks, or model arguments.
</Warning>

`assertCurrent` must synchronously check account policy and access. `prepare: async () => assertCurrent` runs once when the run starts. Return `null` if the route, access tier, or public proof is no longer valid.

Only fresh, isolated, visible, immediate children of that run can be public. The setting does not apply to later turns and does not grant creator or admin rights.

`onVisibleWorkSessions(sessions, creation)` is awaited before those children start, so you can save origin context. `creation.createdSessionKey` is set even when no public URL exists; `sessions` is then empty. The callback may report the same child again, so make writes idempotent by session key. Use `publicRead: true` as proof of public access; a URL alone is not proof.

## Reply delivery

These hooks are optional. Use them when the channel needs previews, its own status display, or custom reply targets.

### Outbound adapters

| Item                        | Meaning                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `chunker(text, limit, ctx)` | Splits text. Apply `ctx.formatting` values such as `maxLinesPerMessage` here, not after chunking.                                           |
| `replyToIdSource`           | `implicit` or `explicit`: where the native reply target came from. Explicit reply tags do not use up an implicit single-use reply.          |
| `sessionKey`                | The session that produced the send, not one inferred from the target. It does not say whether a user or an internal event started the turn. |

### Payload helpers

From `openclaw/plugin-sdk/channel-outbound`:

| Helper                                                   | Use it for                                                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createOutboundPayloadPlan(payloads, context)`           | Raw reply text: reply and audio tags, `MEDIA:` directives, and optional Markdown images                                                                        |
| `createStructuredOutboundPayloadPlan(payloads)`          | Payloads whose controls are already explicit fields. Text stays literal. Also use it last, after you recover or change fields on a normalized reply.           |
| `projectOutboundPayloadPlanForDelivery(plan)`            | The delivery form of either plan                                                                                                                               |
| `preserveReplyPayloadMediaSelection(current, recovered)` | Recovering text from an earlier source while keeping changed media choices                                                                                     |
| `collectReplyMediaEntries(payload, projectedMediaUrls?)` | Filtering media together with its attachment metadata. When recording delivery, request only URLs the transport accepted; `sourceUrls` are not delivery proof. |

From `openclaw/plugin-sdk/reply-payload`:

| Helper                                         | Use it for                                                                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isReplyPayloadTerminalContent(payload)`       | Deciding whether a `final` delivery completes a task. It excludes reasoning, commentary, status, and TTS payloads.                                             |
| `isHostNoticePayload(payload)`                 | Finding host errors and status notices. Agent-to-agent channels can drop them in `messaging.transformReplyPayload`; human-facing channels should deliver them. |
| `copyReplyPayloadMetadata(source, clone)`      | Keeping runtime metadata when you clone a reply                                                                                                                |
| `hasReplyPayloadFinalDeliveryCapture(payload)` | Replies whose delivery the host records. Skip your own transcript copy, and still report the outcome.                                                          |

### Streaming previews

A block with `ReplyPayload.textMode: "delta"` is a new chunk: append it to the current preview. Without `textMode` it replaces the preview. Never infer this from matching prefixes. Finals always replace, and durable sends use the payload's own `text`. When you append, use `stripReplyPayloadResponsePrefix(payload, text)` to remove the repeated response prefix.

To keep literal text from being parsed twice, accept the prepared `OutboundPayloadPlan`:

- `onPreparedBlockReply(plan, context)`
- `sendPreparedReply(kind, plan)` on the dispatcher
- `deliverPrepared(plan, info)` on the adapter
- `deliverPreparedWithProviderMessageSending` for channel turn adapters
- `deliverStructuredInboundReplyWithMessageSendContext({ ...context, plan })` for durable inbound delivery

Raw callbacks still work.

Both durable inbound helpers accept a synchronous `prepareRuntimeHandoff(cfg)` for final replies after a plugin reload. Add it when the sender credential can change outside config (environment, token files, or SecretRef values). Reject a changed sender, and return a config that pins the verified credential. Do not save credentials or change other settings.

### Completion and queue callbacks

| Callback                                  | When it runs                                                                                                                                                                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replyOptions.onAgentRunTerminalOutcome`  | The run for this request ends, including a queued one. It can arrive before any reply is sent.                                                                                                                                          |
| `replyOptions.onFollowupQueueDisposition` | The queue rejected (`queue-cap`, `queue-cap-new`) or evicted (`queue-cap-old`) the message. It will not run, so finalize its status now. Messages kept for a summary stay pending, and report `queue-cap-old` if later evicted from it. |
| `turnAdoptionLifecycle.onDropped(reason)` | Durable ingress: the message was dropped for good (`queue-cap-old` or `queue-cap-new`). Forward and await it.                                                                                                                           |
| `turnAdoptionLifecycle.onAbandoned`       | Durable ingress: the message was released and can be retried, including `queue-cap` when all entries are protected.                                                                                                                     |
| `onSettled`                               | Shared cleanup for every terminal outcome                                                                                                                                                                                               |
| `prepareQueuedOriginReply`                | Before a queued final goes to its origin. Apply captured targeting facts and respect explicit targets.                                                                                                                                  |

A wrapper that overrides only `onAbandoned` misses drops: wrap `onDropped` too, or use `onSettled`. Without `onDropped`, dropped messages are abandoned and replayed.

`onQueuedFollowupReplyBatch` can keep a task open while subagents work. Declare `ownsCompletion(channel)` and optionally `onYielded(runId)`, which runs once when the original run hands its reply to the batch. From then on only the batch settles the task. Pass cancellation through `turnAdoptionLifecycle.abortSignal`; a plain `abortSignal` detaches when a user turn queues.

Each `queuedDeliveryCorrelations` entry belongs to one source message, even when messages are batched:

- `shouldSuppressReply(payload)` runs before a send to the origin. Every source in a batch must agree to suppress it.
- `onReplyDelivered` runs only after confirmed delivery.
- `begin()` cleanup receives an optional settlement:

| Settlement field             | Meaning                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `visibleReplySent`, `failed` | The proven delivery outcome                                                                                         |
| `completed`                  | The run succeeded, including deliberate silence. Cancellation does not count.                                       |
| `transportPending: true`     | The transport still handles delivery and will not call back. Clear activity UI without claiming success or failure. |
| No settlement                | The attempt was deferred, queued for retry, or reports its outcome elsewhere                                        |

## Delegated context reads

Official plugins that OpenClaw has verified can serve delegated read actions under the provider's own access rules. The request needs current provider, account, and conversation context, or an authenticated dashboard user turn. Normal chat, tool, account, destination, and requester policies still apply. Older and unverified plugins can read only the exact current conversation.

Jobs created from a channel read through the account that created them. See [Scheduled tool policy](/automation/cron-jobs/payloads#agent-turn-options).

An adapter lists its covered actions in `actions.readAuthorityActions` and, for those the provider admits, `actions.providerOwnedReadGates`. The host must also mark the action as eligible.

| Provider        | Delegated read actions                                                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discord         | `read`, `search`, `reactions`, `list-pins`, `thread-list`, `channel-info`, `permissions`, `member-info`, `role-info`, `emoji-list`, `channel-list`, `voice-status`, `event-list` |
| Feishu          | `read`, `reactions`, `list-pins`, `member-info`, `channel-info`, `channel-list`, configured `sticker-search`                                                                     |
| Matrix          | `read`, `reactions`, `list-pins`, `emoji-list`, `member-info`, `channel-info`                                                                                                    |
| Mattermost      | `read`                                                                                                                                                                           |
| Microsoft Teams | `read`, `search`, `reactions`, `list-pins`, `member-info`, `channel-info`, `channel-list`, under the [Teams access rules](/channels/msteams/access-control)                      |
| Slack           | `read`, `reactions`, `list-pins`, `member-info`, `emoji-list`, `download-file`                                                                                                   |

Provider limits:

- **Discord:** `permissions` inspects the bot's permissions for an allowed channel. Guild-wide reads need an allowed guild with unrestricted or wildcard channel access. An active `thread-list` that names an allowed parent `channelId` also works. Only direct operators get filtered `channel-list` results; delegated callers need guild-wide access.
- **Slack:** `member-info` covers only the current requester on the same account. `emoji-list` uses the trusted workspace. Neither needs a channel target.

### Read authority in your transport

- Capture `captureChannelReadAuthority()` from `openclaw/plugin-sdk/fetch-runtime` when the request is submitted, before any shared queue.
- Keep that callback through waits and retries. Call it immediately before every provider request, including target lookups, after DNS or dispatcher preparation.
- No callback means no extra read check applies. If it throws, stop; do not retry with a new callback.

The check cannot undo a request already sent.

<a id="effect-authority-in-bundled-transports"></a>
<a id="match-delivery-aliases"></a>

## Scheduled channel administration

Scheduled jobs can change messages and channels only through write actions the adapter declares in `writeAuthorityActions?: readonly ChannelMessageActionName[]` on `ChannelMessageActionAdapter` (`openclaw/plugin-sdk/channel-contract`). The plugin must be an active bundled or verified official registration, and the host must also allow the action. Listing an action in `describeMessageTool` or declaring read support is not enough. Without the declaration, scheduled writes are denied.

Discord declares `writeAuthorityActions: ["channel-edit", "delete", "edit", "pin", "unpin"]`.

| Action                                 | Who can run it                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channel-edit`, including thread edits | Trusted operator jobs, or account jobs with an authenticated native requester                                                                                                                                       |
| `edit`, `delete`, `pin`, `unpin`       | Trusted operator jobs, or account jobs using their recorded creator account and a known creator origin; external origins also bind the job to its provider. The adapter must also declare `providerOwnedReadGates`. |

For account edits, the host supplies `requesterAccountId` and `requesterSenderId` with `senderIsOwner: false` and no `toolContext`. Use them for your normal permission checks. Model arguments cannot supply a requester.

The job's execution policy, `toolsAllow`, account restrictions, enabled actions, and provider permissions still apply. Revoking or narrowing the job, or canceling its run, blocks later requests. Upgrading a plugin does not give an existing job more authority.

To opt in, honor `ChannelMessageActionContext.assertDirectAdapterHandoff`:

1. Keep the exact callback through preparation, lookups, rate-limit queues, and retries.
2. Call it synchronously, immediately before every provider request, including lookups and each retry.
3. If it throws, stop. Do not hide the rejection, replace the callback, or queue the operation for replay.
4. Let a submitted request settle and keep its result, even if authority expires meanwhile. Never replay an accepted change.

`ChannelMessageActionContext.abortSignal` cancels the original call. It may drop requests still waiting in a queue or backoff; a request already sent must settle and keep its outcome.

## Thread membership of message changes

`ChannelMessageActionAdapter` also exposes the optional
`providerOwnedThreadMembership?: readonly ChannelMessageActionName[]` declaration.
List an action there only when its handler confirms, before calling the provider,
that the message it names is in the caller's current thread or topic, and refuses
a message it cannot place there. When `tools.message.crossContext` restricts a turn
inside a thread, the host otherwise lets edits, deletes, pins, reactions and similar
changes reach only the thread's root and the message that started the turn. For a
listed action on a bundled registration, it leaves that check to the handler on
delegated calls. A direct operator's call bound to a thread, such as
`/tools/invoke` with conversation headers, keeps the host's rule. Telegram declares
`react`, `edit`, and `delete`, which its topic binding covers for delegated calls.

Set `threading.replyFollowsAnchor: true` when a reply posts into the conversation
that holds the message it answers, whatever the target names (Feishu replies by
message id alone). Under a cross-context restriction, a turn outside any thread may
then reply only to the message that started it, since the host cannot tell which
conversation holds any other message.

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
Some bundled helper interfaces exist only for bundled-plugin maintenance. In new channel
plugins, use the generic channel/setup/reply/runtime subpaths. Subpaths listed as **Private-local** in
[Plugin SDK subpaths](/plugins/sdk-subpaths) work only in bundled and official plugins.
</Note>

## Next steps

- [Provider Plugins](/plugins/sdk-provider-plugins) - if your plugin also provides models
- [SDK Overview](/plugins/sdk-overview) - full subpath import reference
- [SDK Testing](/plugins/sdk-testing) - test utilities and contract tests
- [Plugin Manifest](/plugins/manifest) - full manifest schema

<a id="where-each-section-moved"></a>

## More channel topics

- <a id="channel-message-adapter"></a><a id="message-adapter"></a><a id="progress-visibility-acceptance"></a><a id="quiet-progress-presentation"></a><a id="quiet-acknowledgement-and-coalesced-progress"></a><a id="commentary-delivery-ownership"></a><a id="tts-voice-delivery"></a>[Channel message adapter](/plugins/sdk-channel-plugins/message-adapter): the `message` adapter, progress visibility, commentary, and native TTS voice delivery.
- <a id="durable-channel-ingress"></a><a id="inbound-ingress-(experimental)"></a><a id="inbound-ingress-experimental"></a><a id="durable-ingress-and-replay-dedupe"></a><a id="transport-classes-and-retention"></a><a id="at-least-once-side-effects"></a><a id="dynamic-policy-publication"></a><a id="account-scoped-restart-contract"></a>[Durable channel ingress](/plugins/sdk-channel-plugins/durable-ingress): the ingress resolver, replay dedupe, retention, side effects, and restarts.
- <a id="channel-status-and-media"></a><a id="runtime-lifecycle-status"></a><a id="typing-indicators"></a><a id="media-source-params"></a><a id="native-payload-shaping"></a>[Channel status and media](/plugins/sdk-channel-plugins/status-and-media): runtime status, typing, media limits and sources, and native payloads.
- <a id="channel-sessions-and-bindings"></a><a id="session-conversation-grammar"></a><a id="conversation-route-ownership"></a><a id="account-scoped-conversation-binding-support"></a>[Channel sessions and bindings](/plugins/sdk-channel-plugins/sessions-and-bindings): session grammar, route ownership, and conversation bindings.
- <a id="channel-approvals"></a><a id="approvals-and-channel-capabilities"></a><a id="approval-auth"></a><a id="payload-lifecycle-and-setup-guidance"></a><a id="native-approval-delivery"></a><a id="narrower-approval-runtime-subpaths"></a>[Channel approvals](/plugins/sdk-channel-plugins/approvals): approval capabilities, auth, payloads, and native delivery.
- <a id="channel-setup-and-config"></a><a id="setup-subpaths"></a><a id="account-schemas-and-inheritance"></a><a id="other-narrow-channel-subpaths"></a>[Channel setup and config](/plugins/sdk-channel-plugins/setup-and-config): setup subpaths, account schemas, and other narrow subpaths.
- <a id="channel-mention-policy"></a><a id="inbound-mention-policy"></a>[Channel mention policy](/plugins/sdk-channel-plugins/mention-policy): mention evidence and inbound mention policy.

## Related

- [Plugin SDK setup](/plugins/sdk-setup)
- [Building plugins](/plugins/building-plugins)
- [Agent harness plugins](/plugins/sdk-agent-harness)
