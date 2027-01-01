---
summary: "Forum topic session keys, topic config inheritance, per-topic agents, and ACP bindings"
read_when:
  - Routing a forum topic to its own agent
  - Working out a Telegram session key for a topic
  - Binding an ACP harness session to a topic
title: "Telegram threads and sessions"
sidebarTitle: "Threads and sessions"
---

How forum topics map to sessions, agents, and ACP bindings.

## Find a topic

Use the account that owns the chat. Pass the numeric group or private chat ID without a topic suffix.

```bash
openclaw message thread list --channel telegram --account work --target=-1001 --limit 20
openclaw message thread list --channel telegram --account work --target=456 --json
```

The Gateway checks the selected account and agent before returning a page. It combines explicit topic settings, account-specific peer bindings, active bindings, saved conversations and topics the bot has observed. A wildcard binding does not add topic addresses. A title or status learned by one bot stays with that account. Older group cache entries without an account cannot supply a title. A saved topic address can still appear with no title. In a DM, a reply ID on its own identifies a reply chain. Even if a known topic has the same number, the reply stays with its own agent. Use the returned target to reply.

Choosing `--account` selects the bot. The CLI still lists topics for the current agent. If a topic is bound to another agent, an operator can list that agent's topics without changing the binding. For example, to check the `ops` agent on the `work` bot, run

```bash
openclaw gateway call conversations.list --params '{"agentId":"ops","channel":"telegram","threads":{"accountId":"work","parent":"-1001"}}' --json
```

Telegram's [Bot API](https://core.telegram.org/bots/api#forumtopic) does not provide a full list of old topics. If the right agent and bot have never seen a topic, send a command there, [import its ID](#import-missing-topics), or add its ID under the chat's `topics` configuration. Forums also accept topic links. In a channel inbox, check that the bot received a message in the conversation. Inboxes do not support topic imports.

The terminal shows a reminder once per operator, account and chat. Concurrent terminal requests share the same reminder. If the first request stops before the terminal acknowledges it, the reminder becomes available again after one minute. JSON output and dry runs leave it unread. If the terminal cannot save the acknowledgement, it keeps the results and warns that the reminder may appear again. No reminder goes to Telegram.

Forum lookups use the same call budget as messages and edits. If a lookup reports that the group is busy, wait for the indicated delay before trying again.

A successful `--json` listing includes `payload.partial: true`. A dry run skips discovery and returns no page. A separate `payload.hasMore` tells you whether another page of known topics exists. Pass `payload.nextPageToken` to `--page-token` with the same account and chat. `thread.observedAt` is the last known observation time in milliseconds since the Unix epoch, when available. Reading the directory does not refresh it.

The agent's `thread-list` action only describes its current authenticated topic. Cross-topic listings require operator access to `conversations.list`.

## Import missing topics

Use a topic ID or copy a [topic link](https://core.telegram.org/api/links#forum-topic-links)
from Telegram. Preview the resolved addresses first. Repeat the command with
`--apply` to add them to this agent's directory.

```bash
openclaw message thread import --channel telegram --account work --target=-1012345678901 --topic 23 --topic https://t.me/c/12345678901/28
```

Replace the example chat and topic IDs with your own. For a private chat,
enable topic mode for the selected bot and use numeric topic IDs. For a
group, a public link must match the forum's current username. A message
link with an explicit thread also works.
Check single-number links carefully. Telegram uses the same format for
ordinary messages and topic creation messages. The bot can confirm the
parent chat but cannot verify individual inactive topics.

To add a historical list from a Telegram client you control, save a JSON
snapshot for one account and chat. Use up to 100 entries per file and keep
each file under 256 KiB. For a longer history, import additional batches.

```json
{
  "channel": "telegram",
  "accountId": "work",
  "parent": "-1012345678901",
  "threads": [{ "id": "23", "name": "Builds" }, { "id": "28" }]
}
```

```bash
openclaw message thread import --channel telegram --account work --target=-1012345678901 --snapshot topics.json
openclaw message thread import --channel telegram --account work --target=-1012345678901 --snapshot topics.json --apply
```

The CLI reads the file locally. The Gateway checks the account, parent and
agent's route for every entry before applying a batch. Existing entries keep
their labels. Duplicate IDs count once. Conflicting names, disabled topics,
known deletions and links from other chats need correction before retrying.
An import never sends a message, creates a session, grants chat access or
removes topics missing from the file. Listings still report partial coverage.

### Replace an old conversation reference

A private topic belongs to one bot on one Bot API endpoint. A forum topic
belongs to the forum on that endpoint. Switching bots on the same account
and endpoint preserves imported forum names. Changing the `apiRoot` path
starts a separate directory for both kinds of topic.

An older private session can lack a bot ID. OpenClaw keeps the history and
label but cannot verify the original bot. If a saved `conversationRef` no
longer works, verify the bot, endpoint, chat and topic in Telegram. List
the current account's topics with `message thread list --json`. If the
topic is missing, preview and apply an import for the verified ID.

```bash
openclaw message thread import --channel telegram --account work --target=456 --topic 77
openclaw message thread import --channel telegram --account work --target=456 --topic 77 --apply
openclaw message thread list --channel telegram --account work --target=456 --json
```

Find the matching `target` in `payload.threads`. Use its `conversationRef`
in place of the old value in calls to `conversations.send`. Importing a
topic leaves old references unchanged.

## Find configured topics

List the topic IDs configured for one Telegram account. Replace `work` with the account ID.

```bash
openclaw directory groups list --channel telegram --account work --query=topics:-1001
openclaw directory peers list --channel telegram --account work --query=topics:456
```

Replace `-1001` with a configured group ID and `456` with a private chat ID. OpenClaw calls
`getChat` for that chat to distinguish forum topics (`:topic:`) from channel inboxes
(`:direct-topic:`). The second command reads private bot topics from configuration.
Use the returned address, such as `-1001:topic:23`, as the message target.
These results cover explicit, enabled topic entries. Wildcard rules do not identify individual topics.
Telegram's Bot API cannot list every topic in a chat.

## Forum topics and sessions

<AccordionGroup>
  <Accordion title="Forum topics and thread behavior">
    Forum supergroups: topic session keys append `:topic:<threadId>`; replies and typing target the topic thread; topic config path is `channels.telegram.groups.<chatId>.topics.<threadId>`.

    Topic IDs must be positive integers. OpenClaw rejects topic `0` in delivery targets and explicit thread options before making Telegram requests.

    General topic (`threadId=1`) is a special case: message sends omit `message_thread_id` (Telegram rejects `sendMessage(...thread_id=1)` with "thread not found"), but typing actions still include `message_thread_id` (empirically required for the typing indicator to appear).

    Topic entries inherit group settings unless overridden (`requireMention`, `requireMentionInBotThreads`, `allowFrom`, `skills`, `systemPrompt`, `enabled`, `groupPolicy`). `agentId` is topic-only and does not inherit from group defaults. `topics."*"` sets defaults for every topic in that group; exact topic IDs still win over `"*"`.

    **Per-topic agent routing**: each topic can route to a different agent via `agentId` in the topic config, giving it its own workspace, memory, and session:

    ```json5
    {
      channels: {
        telegram: {
          groups: {
            "-1001234567890": {
              topics: {
                "1": { agentId: "main" },      // General topic -> main agent
                "3": { agentId: "zu" },        // Dev topic -> zu agent
                "5": { agentId: "coder" }      // Code review -> coder agent
              }
            }
          }
        }
      }
    }
    ```

    Each topic then has its own session key, for example `agent:zu:telegram:group:-1001234567890:topic:3`.

    **Persistent ACP topic binding**: forum topics can pin ACP harness sessions through top-level typed bindings (`bindings[]` with `type: "acp"`, `match.channel: "telegram"`, `peer.kind: "group"`, and a topic-qualified id like `-1001234567890:topic:42`). Currently scoped to forum topics in groups/supergroups. See [ACP Agents](/tools/acp-agents).

    **Thread-bound ACP spawn from chat**: `/acp spawn <agent> --thread here|auto` binds the current topic to a new ACP session; follow-ups route there directly, and OpenClaw pins the spawn confirmation in-topic. Controlled by `session.threadBindings.spawnSessions` (default: `true`).

    Bindings to ordinary OpenClaw sessions retain their target after reload or restart and are not checked as ACP sessions during startup cleanup. Idle and maximum-age expiry still apply.

    Startup waits for stored thread bindings before accepting updates. Shutdown drains accepted binding changes before a replacement bot reloads them. Bundled Telegram handlers persist bindings through the shared SQLite worker so storage does not block message handling. Deprecated synchronous Plugin SDK touch and lifecycle setters keep their immediate behavior on the same binding owner until the next SDK major.

    Disabling `threadBindings.enabled` globally, for Telegram, or for one account leaves ordinary Telegram messages working.

    Template context exposes `MessageThreadId` and `IsForum`. DM chats with `message_thread_id` use thread-aware session keys when Telegram reports topics enabled. Native private-topic messages and title updates also establish topic scope when startup `getMe` data is stale.
    A reply ID alone does not activate a topic binding. An ordinary reply stays with the chat's agent unless you explicitly set `direct.<chatId>.topics.<id>.agentId`. With topics enabled, that agent uses a separate session for the reply ID. With topics disabled, the reply shares the chat session. Run `openclaw doctor --fix` to remove the retired `dm.threadReplies` and `direct.*.threadReplies` overrides.

    Observed private-topic creation and rename events update the existing session's name in the connected Control UI without starting an agent turn. A manually chosen session label keeps priority over the native topic name. Renaming an unmessaged topic does not create a session.

    If two bot accounts share a session, the session shows the active bot's topic name. OpenClaw remembers each bot's title and whether you chose it, even after the topic cache evicts the entry. Renaming the other bot's topic leaves the active title and reply destination alone.

    Some Telegram clients create a DM topic in threaded mode but deliver the user's first message to the root chat: the bot sees a `forum_topic_created` service message with the new `message_thread_id`, then the message itself without one. When the same user's root message arrives within 3 seconds of a topic they created, OpenClaw treats it as the first message of that topic, so the session and the reply land in the topic instead of leaving it empty. Topics created by the bot and group chats are not affected.

  </Accordion>
</AccordionGroup>

## Manage a forum topic

Set `channels.telegram.accounts.<id>.actions.manageForumTopics` to `true` on the account that manages the group. The setting defaults to off. To enable it across accounts, set `channels.telegram.actions.manageForumTopics`. Per-account settings take precedence.

The bot needs the **Manage Topics** administrator right unless it created the topic. For General, it always needs that right. Use a numeric group ID and an explicit topic ID. A delegated action can only change its current topic on the same account.

```bash
openclaw message thread close --channel telegram --target=-1001:topic:23
openclaw message thread reopen --channel telegram --target=-1001:topic:23
openclaw message thread hide --channel telegram --target=-1001:topic:1
openclaw message thread unhide --channel telegram --target=-1001:topic:1
```

Hiding General also closes it. Unhiding it leaves it closed. Reopen General to allow messages again and make it visible. These actions apply to [forum supergroups](https://core.telegram.org/bots/api#closeforumtopic) only.

## Delete a topic

[Telegram deletes the topic and every message in it](https://core.telegram.org/bots/api#deleteforumtopic). To stop new posts and keep the messages, close the forum topic instead.

Only a direct Gateway administrator can delete a topic. Enable `channels.telegram.accounts.<id>.actions.deleteForumTopic` on the selected account. It defaults to off. In a forum supergroup the bot needs the **Delete Messages** administrator right, even for a topic it created. Private bot topics also support deletion. General and channel inbox topics cannot be deleted this way.

First check the account and full topic address. Without confirmation, the command stops before contacting Telegram.

```bash
openclaw message thread delete --channel telegram --account work --target=-1001:topic:23
```

Check the account, Bot API endpoint, chat and topic, then repeat the command with the exact confirmation the Gateway shows. On the public Telegram API, the example uses `--confirm-delete work:-1001:topic:23`. A custom `apiRoot` adds `:api:` and an endpoint identifier. Include that suffix. Changing the endpoint requires a fresh confirmation. For a private topic, use the value the Gateway shows, such as `--confirm-delete work:bot:123456:456:topic:77`. The number after `bot` identifies the bot, even if you rotate its token. Replacing the bot requires a new confirmation.

Use the numeric forum ID for saved topics and bindings. You can send to a username directly, but usernames can move between forums. OpenClaw skips saved forum topics and bindings that identify the forum only by username. At startup, the Telegram log reports the account, the number of skipped bindings and up to five addresses. OpenClaw keeps the original records on disk. Verify the forum in Telegram, then use the integration that created the binding to bind the existing session to the numeric address, such as `-1001:topic:23`. Plugin authors can call `getSessionBindingService().bind` with the original account and target session key, the numeric conversation ID and `placement: "current"`. Use `targetKind: "session"` for ordinary and ACP sessions or `targetKind: "subagent"` for a subagent. Starting a new session creates a different target.

After Telegram confirms deletion, OpenClaw hides the forum topic from thread lists, saved destinations, search results and active bindings for every bot using the same Bot API root. A different API root can serve an independent test network. Only the account that deleted the topic can retry cleanup of its cache and bindings. Other accounts keep their stored records. Cleanup leaves names, creators and bindings from other endpoints intact. Local session history stays available.

For private topics the deletion record belongs to the Bot API root, account and bot. Rotating its token preserves the record. Replacing the bot or changing the root's path starts a separate record. Hostname capitalization and default ports do not change the root.

If OpenClaw cannot read a forum topic's deletion record during startup, it keeps that binding on disk and skips it. Other verified bindings remain available. Check local storage and restart the Telegram account to restore the skipped bindings.

Older bindings can lack an endpoint ID. Private bindings can also lack a bot ID. OpenClaw keeps these records on disk and warns you during cleanup. Repeating deletion leaves them in place.

If a private topic binding lacks either ID, OpenClaw skips it at startup and logs the affected account. Verify the bot, Bot API endpoint and topic in Telegram, then use the original integration to bind the same session again. Binding a different session leaves the old record inactive.

OpenClaw preserves private topic names saved without a bot ID, but leaves them out of topic listings and imports. If the current bot sees the same topic ID, the new activity appears without the old name. You can import a missing topic with a name for the current bot.

If OpenClaw records the deletion but cannot clear the cache or binding, repeat the same command with the same bot to retry local cleanup. Once cleanup finishes, repeating the command leaves local data alone. An unfinished private cleanup skips names and bindings that another bot has replaced. If the warning says OpenClaw could not record the deletion, verify it in Telegram, check local storage and remove stale topic entries from configuration. Do not retry deletion in that case.

If the connection drops after Telegram receives a create or delete request, OpenClaw reports the uncertain outcome. Check the topic in Telegram before trying again.

## Bot-created forum topics

Set `requireMentionInBotThreads` on a group or topic to override mention gating only in forum topics created by the receiving bot. `false` allows unmentioned messages to start turns there; `true` requires a mention, including for replies to the bot. Omission preserves existing behavior. A topic setting wins over the selected group setting. The same paths are available under `channels.telegram.accounts.<accountId>.groups`.

OpenClaw records the creator from an observed `forum_topic_created` service message or from a successful topic creation by the bot. Ownership is specific to that bot: another bot's topic or a human-created topic keeps its ordinary mention policy. Replying in a topic does not make the bot its creator.

Topic ownership persists alongside topic names in the existing cache, which retains up to 2,048 recently used topics. Topics created before OpenClaw observed them and evicted entries keep the ordinary mention policy. Telegram does not provide a topic-owner lookup to recover those facts. This setting does not change DM topics, authorization, group silence policy, or visible-reply policy. See [Mention behavior](/channels/telegram/access-control#access-control-and-activation) for configuration and Telegram visibility requirements.
