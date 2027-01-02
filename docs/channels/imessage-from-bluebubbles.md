---
summary: "Translate old BlueBubbles configs to the official iMessage plugin: key mapping, group allowlist gates, and cutover verification."
read_when:
  - Planning a move from BlueBubbles to the official iMessage plugin
  - Translating BlueBubbles config keys to iMessage equivalents
  - Verifying imsg before enabling the iMessage plugin
title: "Coming from BlueBubbles"
---

BlueBubbles support was removed. OpenClaw supports iMessage only through the official `@openclaw/imessage` plugin, which runs the [`imsg`](https://github.com/steipete/imsg) CLI on your Messages Mac. It needs no server, webhook, or port.

OpenClaw ignores a leftover `channels.bluebubbles` block. Follow this guide to move it to `channels.imessage`.

<a id="migration-checklist" />
<a id="what-imsg-does" />

## Before you start

1. Install the plugin with `openclaw plugins install @openclaw/imessage` and check the [application result](/plugins/manage-plugins#apply-changes-and-inspect).

2. Install `imsg` on the Mac that runs Messages.app:

   ```bash
   brew install steipete/tap/imsg
   brew update && brew upgrade imsg
   imsg --version
   ```

   If the Gateway uses SSH, run this and every `imsg` command below in the same remote user context.

3. Verify read, watch, send, and RPC. Replace `42` with a real chat id:

   ```bash
   imsg chats --limit 10 --json | jq -s
   imsg history --chat-id 42 --limit 10 --attachments --json | jq -s
   imsg watch --chat-id 42 --reactions --json
   imsg send --chat-id 42 --text "OpenClaw imsg test"
   imsg rpc --help
   ```

   - `unable to open database file`, empty output, or `authorization denied`: grant Full Disk Access to the process that launches `imsg` (terminal, editor, Node, Gateway service, or SSH parent), then reopen it.
   - Sends need Automation permission for Messages.app. If reads work but sends fail with AppleEvents `-1743`, see [SSH wrapper sends fail with AppleEvents -1743](/channels/imessage/setup#requirements-and-permissions-macos).

4. Enable the private API bridge. Replies, tapbacks, effects, polls, attachment replies, read receipts, typing, and group actions depend on it; basic send, history, and watch do not:

   ```bash
   imsg launch
   imsg status --json
   ```

   `imsg launch` requires SIP to be disabled and, on modern macOS, relaxed library validation. See [Enabling the imsg private API](/channels/imessage/private-api#enabling-the-imsg-private-api).

5. Back up your config:

   ```bash
   cp ~/.openclaw/openclaw.json ~/.openclaw/openclaw.json.bak
   ```

Linux can inspect a copied `chat.db` but cannot send or watch live messages. Remote `imsg` v0.13.4 has three limits: poll votes must use `pollOptionId`, attachment replies cannot target a nonzero message part index, and your own approval tapback stays pending if live delivery misses it. For the last one, upgrade to `imsg` 0.14.0 or newer, or settle the request on the Gateway with `openclaw approvals resolve <id> allow-once` (or `deny`).

## Config translation

These keys move from `channels.bluebubbles` to `channels.imessage` with the same meaning: `enabled`, `dmPolicy` (default `pairing`), `allowFrom`, `groupPolicy` (default `allowlist`), `attachmentRoots`, `textChunkLimit` (default 4000), and `accounts.*`. These need attention:

| Key under `channels.imessage`         | What changes                                                                                                                                                                                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverUrl`, `password`, webhook URLs | Removed. Drop them.                                                                                                                                                                                                                                                   |
| `cliPath`                             | New. Path to `imsg` (default `imsg`). If the Gateway is not on the Messages Mac, use an absolute path to an SSH wrapper on the Gateway host.                                                                                                                          |
| `dbPath`                              | New. Optional `chat.db` override; for SSH, an absolute path on the Messages Mac.                                                                                                                                                                                      |
| `remoteHost`                          | New. Messages Mac as `host` or `user@host`. Simple SSH wrappers are detected automatically; set it for complex ones. Enables attachment transfer over SSH/SCP.                                                                                                        |
| `remoteAttachmentRoots`               | New. Only used with `remoteHost`.                                                                                                                                                                                                                                     |
| `groupAllowFrom`                      | When unset, falls back to `allowFrom`. An explicit `[]` blocks all groups under `groupPolicy: "allowlist"`.                                                                                                                                                           |
| `groups`                              | Copy `"*"` verbatim; re-key other entries by numeric `chat_id` ([Group registry footgun](#group-registry-footgun)). `requireMention`, `tools`, `toolsBySender`, and `systemPrompt` carry over.                                                                        |
| `sendReadReceipts`                    | Default `true`. Needs the private API.                                                                                                                                                                                                                                |
| `includeAttachments`                  | Off by default. Set it explicitly, or inbound photos and media are silently dropped.                                                                                                                                                                                  |
| `mediaMaxMb`                          | Default 16 MB (BlueBubbles default was 8 MB).                                                                                                                                                                                                                         |
| `coalesceSameSenderDms`               | Removed; do not migrate. `imsg` 0.13.1 and newer does this. `openclaw doctor --fix` removes a stale iMessage key.                                                                                                                                                     |
| `enrichGroupParticipantsFromContacts` | Not needed; `imsg` supplies sender names.                                                                                                                                                                                                                             |
| `actions.*`                           | Same toggles (`reactions`, `edit`, `unsend`, `reply`, `sendWithEffect`, `renameGroup`, `setGroupIcon`, `addParticipant`, `removeParticipant`, `leaveGroup`, `sendAttachment`) plus new `polls`. All default to enabled; private API actions still require the bridge. |

## Group registry footgun

<Warning>
BlueBubbles keyed `groups` by chat GUID or identifier. iMessage keys them by numeric `chat_id`. Entries copied verbatim never match, so every group message is dropped.
</Warning>

A group message must pass two gates:

1. **Sender / chat-target allowlist** (`channels.imessage.groupAllowFrom`, falling back to `allowFrom`): matches the sender handle or a `chat_id:`, `chat_guid:`, or `chat_identifier:` entry.
2. **Group registry** (`channels.imessage.groups`):
   - No `groups` block: groups pass.
   - Entries but no `"*"`: only the listed `chat_id` keys pass, even under `groupPolicy: "open"`.
   - `"*"` present: every group passes.

Get `chat_id` values from `imsg chats`. The minimum config admits the listed senders or chats in any group:

```json5
{
  channels: {
    imessage: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["+15555550123", "chat_guid:any;-;..."],
    },
  },
}
```

Drops are logged at `warn`:

- At startup: `imessage: groupPolicy="allowlist" for account "<id>" but no group sender allowlist is configured ...`. Set `groupAllowFrom` or `allowFrom`; adding `groups` alone does not help.
- Once per chat: `imessage: dropping group message from chat_id=<id> ... not in channels.imessage.groups allowlist`. Add that key.

## Step-by-step

1. Translate the config with the new block disabled:

   ```json5
   {
     channels: {
       imessage: {
         enabled: false, // flip to true when ready to cut over
         cliPath: "/opt/homebrew/bin/imsg",
         dmPolicy: "pairing",
         allowFrom: ["+15555550123"], // copy from bluebubbles.allowFrom
         groupPolicy: "allowlist",
         groupAllowFrom: [], // copy from bluebubbles.groupAllowFrom
         groups: { "*": { requireMention: true } }, // wildcard copies verbatim; re-key per-chat entries by chat_id
         // actions default to enabled; set individual toggles false to disable
       },
     },
   }
   ```

2. Set `channels.imessage.enabled: true`, let [hot reload](/gateway/configuration/hot-reload) apply it (or start the Gateway), and check the channel:

   ```bash
   openclaw channels status --probe --channel imessage   # expect "works"; --json shows privateApi.available: true
   ```

   If `privateApi.available` is `false`, see [Verify the bridge](/channels/imessage/private-api#setup). The check needs a reachable Gateway and an enabled account.

3. Send the agent a direct message and confirm the reply.

4. Test an allowed group separately; working DMs do not prove groups work. If it stays silent, look for the two `warn` lines above.

5. From a paired DM, ask the agent to react, edit, unsend, reply, send a photo, and rename a group or change its participants. If an action throws `iMessage <action> requires the imsg private API bridge`, run `imsg launch` again and refresh with `openclaw channels status --probe`.

6. Remove the BlueBubbles server and the `channels.bluebubbles` block.

## Action parity at a glance

The iMessage plugin supports the actions BlueBubbles offered: text and SMS fallback, media, threaded replies, tapbacks, edit and unsend (macOS 13+ recipients), screen effects, rich text, group rename, icon, and membership changes, read receipts, typing, and URL-preview coalescing. The plugin adds native polls (`actions.polls`; recipients need iOS/macOS 26+ for native rendering).

Messages missed while the Gateway was down are recovered automatically, with a wider window on local setups. See [Inbound recovery after a bridge or gateway restart](/channels/imessage/messaging#inbound-recovery-after-a-bridge-or-gateway-restart).

## Pairing, sessions, and ACP bindings

- **Pairing approvals do not transfer.** Senders approved only through pairing must pair again, or you add their handles to `allowFrom`.
- **History does not transfer.** iMessage starts new sessions. DMs use the agent main session by default; groups use `agent:<agentId>:imessage:group:<chat_id>`.
- **ACP bindings** with `match.channel: "bluebubbles"` must change to `"imessage"`. The `match.peer.id` shapes are identical.

## No rollback channel

There is no BlueBubbles runtime to switch back to. If verification fails, set `channels.imessage.enabled: false`, confirm the channel stopped with `openclaw channels status`, fix the `imsg` problem, and retry. If automatic config reload is off, follow [manual application](/gateway/configuration/hot-reload).

To import the pre-June `imessage/reply-cache.jsonl` file, [upgrade through `2026.9.5`](/install/updating#upgrading-very-old-versions) and run its Doctor first. Current releases don't import it: `openclaw doctor --fix` moves it into `imessage/retired-before-july-2026/` and keeps it there. Gateway startup may already have moved it.

## Related

- [BlueBubbles removal and the imsg iMessage path](/announcements/bluebubbles-imessage)
- [iMessage](/channels/imessage) — full channel reference, including `imsg launch` setup
- [Pairing](/channels/pairing)
- [Channel routing](/channels/channel-routing)
