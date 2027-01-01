---
summary: "Setup subpaths, account schemas and inheritance, and the other narrow channel subpaths for config, inbound, targets, and threading"
read_when:
  - You are building a channel setup wizard or setup entry
  - You need account schema defaults, policy refinement, or config inheritance
  - You want the narrow channel subpaths for a hot entrypoint
title: "Channel setup and config"
sidebarTitle: "Setup and config"
---

Set up channel onboarding and account config, and choose small SDK imports. Part of the
[Building channel plugins](/plugins/sdk-channel-plugins) guide.

## Setup subpaths

| Subpath                             | Use                                                                                                                                                                                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw/plugin-sdk/setup-runtime` | Setup helpers that are safe at runtime: `createSetupTranslator`, `createPatchedAccountSetupAdapter`, `createEnvPatchedAccountSetupAdapter`, `createSetupInputPresenceValidator`, `promptResolvedAllowFrom`, `splitSetupEntries`                                       |
| `openclaw/plugin-sdk/channel-setup` | Setup for channels the user has not installed yet: `createOptionalChannelSetupSurface`, `createOptionalChannelSetupAdapter`, `createOptionalChannelSetupWizard`, `DEFAULT_ACCOUNT_ID`, `createTopLevelChannelDmPolicy`, `setSetupChannelEnabled`, `splitSetupEntries` |
| `openclaw/plugin-sdk/setup`         | Everything, including heavier helpers such as `moveSingleAccountChannelSectionToDefaultAccount(...)`                                                                                                                                                                  |

To show "install this plugin first" in setup, use `createOptionalChannelSetupSurface(...)`. It
rejects config writes with the same message everywhere.

If setup or auth can come from environment variables, declare them in the channel config schema and
setup descriptors.

Add `openclaw.setupEntry` in `package.json` so commands such as `status`, `channels list`, and
`channels status` can show the channel before the plugin starts. The file must be safe to import. It
returns channel metadata, the config and status adapters, and secret targets. Do not start clients
or listeners from it.

Keep the main entry light too. Load setup wizards, transport clients, and services from
`registerFull(...)`, runtime setters, or lazy adapters.

## Account schemas and inheritance

Use these helpers from `openclaw/plugin-sdk/channel-config-schema`:

- `buildChannelAccountSchemaParts` returns `accountShape` and `rootPolicyShape`. Spread
  `rootPolicyShape` into the root schema only; it defaults DMs to `pairing` and groups to
  `allowlist`. An account without a policy inherits the root.
- `refineChannelDmPolicy({ channelId, value, ctx })` checks the root policy against `allowFrom`.
  Pass `accountId` to check one account with inheritance.

<Warning>
Do not put policy defaults on account entries: they hide the operator's root settings. Do not remove
them from the root: that can leave group access open.
</Warning>

At runtime, use `mergeAccountConfig` or `resolveMergedAccountConfig` from
`openclaw/plugin-sdk/account-helpers`. Account fields replace root fields, including explicit empty
collections. Options change that:

| Option                        | Effect                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `nestedObjectKeys`            | Merges these objects one level deep instead of replacing them.                        |
| `inheritEmptyKeys`            | Maps a field to `"array"` or `"object"`, so an empty account value inherits the root. |
| `preserveRootAllowFrom: true` | Ignores an account wildcard when the root list names specific senders.                |

### Stored account-key selection

An account key in the config file can be spelled differently from the account id. Use
`resolveAccountKey` from `openclaw/plugin-sdk/account-resolution` to find the stored key, and write to
that key so you update the entry that readers use.

In a registered channel callback, call
`resolveAccountKey(accounts, accountId, undefined, undefined, { channelId })`. It applies the rule from
the manifest that owns the channel.

`resolveAccountKey(accounts, accountId, normalizeAccountId?, policy?, options?)` returns a
stored key or `undefined`:

| Argument               | Meaning                                                                                                                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts`             | The account map from config, or `undefined`.                                                                                                                                                                                             |
| `accountId`            | The requested account id.                                                                                                                                                                                                                |
| `normalizeAccountId`   | Optional normalizer. Without a policy or normalizer, keys match case-insensitively.                                                                                                                                                      |
| `policy`               | Optional `ChannelAccountKeyPolicy`. Use `{ canonicalAliases: "always" }` to accept routing-normalized aliases, or `{ canonicalAliasesRequireOwnField: "field" }` to require a nonempty string in that account field for other spellings. |
| `options.channelId`    | Channel whose manifest supplies the policy. An explicit `policy` takes precedence.                                                                                                                                                       |
| `options.allowMissing` | Returns the key to create when none is stored. Reserved object keys throw.                                                                                                                                                               |

The v2026.9.4 SDK does not export `resolveAccountKey`; require a newer host.

`resolveNormalizedAccountEntry(accounts, accountId, normalizeAccountId, policy?)` returns the entry
instead of its key, or `undefined` when nothing matches.

`resolveMergedAccountConfig` takes `channelConfig`, `accounts`, and `accountId`, plus optional
`normalizeAccountId`, `channelId`, and `accountKeyPolicy`. The setup and config adapter factories, and
the scoped setup, account-name, enable, delete, and field-clear helpers, also accept
`accountKeyPolicy`. Pass them the normalized routing ID, not a stored spelling.

Declare the rule in
[`channelAccountKeyPolicies`](/plugins/manifest/surfaces#channelaccountkeypolicies-reference) so every
reader and writer uses it. OpenClaw refuses to delete an account when that would activate another entry
with a colliding key.

## Other narrow channel subpaths

| Import                                                                                    | Use                                                                              |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `openclaw/plugin-sdk/account-core`, `account-id`, `account-resolution`, `account-helpers` | Multi-account config and default-account fallback                                |
| `openclaw/plugin-sdk/inbound-envelope`, `channel-inbound`                                 | Inbound routes, envelopes, and dispatch                                          |
| `openclaw/plugin-sdk/channel-targets`                                                     | Target parsing                                                                   |
| `openclaw/plugin-sdk/channel-outbound`                                                    | Outbound identity, sends, and payload planning                                   |
| `openclaw/plugin-sdk/thread-bindings-runtime`                                             | Thread-binding lifecycle and adapter registration                                |
| `createInboundEventDeliveryCorrelation(...)` from `inbound-event-delivery`                | Clears an inbound-event marker after a successful send. Create one per channel.  |
| `buildThreadAwareOutboundSessionRoute(...)` from `channel-core`                           | Keeps an explicit `replyToId`/`threadId`, or recovers the current thread session |

### Show how a run ended

`readAgentRunTerminalOutcome(dispatchResult)` from `openclaw/plugin-sdk/channel-inbound` tells status UI
how the agent run ended. It returns `"completed"`, `"failed"`, or `"aborted"`. `"aborted"` means the user
stopped the run, so do not show it as a failure. It returns `undefined` when no agent run started, for
example for commands and duplicates. It does not say whether a message was delivered.

### Reply to the current message

The `threading.resolveReplyTransport` hook can receive these optional facts:

| Field              | Meaning                                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replyToCurrent`   | The reply is meant for the current message. If your API needs a thread root, resolve it against the current thread without redirecting explicit `replyToId` targets. |
| `currentMessageId` | For queued replies to the originating channel, the inbound message ID. It is context, not an explicit reply target.                                                  |
| `to`, `sessionKey` | Lets you match a message to a thread created in the same turn.                                                                                                       |

## Bot settings

If your platform lets a bot change its own settings, add `botSettings` so that the agent can propose a change through the `openclaw` tool. A person approves every change, even with Full access. Both functions receive the config, an optional account, the setting name and whether to turn it on:

- `describe` returns the account, the bot's permanent ID and the text a person sees before approving. Name the bot and say what will change for people. It must not change anything.
- `apply` also receives the approved `botId` and `assertCurrent`. Refuse if the account now uses a different bot. Call `assertCurrent()` immediately before the write: it throws if the request or the account was stopped. Then make the change, confirm it with the platform and return a summary.

Throw an error with the next step if the setting is unknown or the bot cannot be checked; OpenClaw then makes no change. The types are `ChannelBotSettingsAdapter` and `ChannelBotSettingChange` from `openclaw/plugin-sdk/channel-contract`.
