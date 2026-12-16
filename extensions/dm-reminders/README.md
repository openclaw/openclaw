# Direct reminders

An opt-in text-only reminder service for non-owner direct chats. The channel user needs no Gateway login. It never grants access to the automations tool or other people's schedules. It is not an alternative authorization path into cron. It cannot migrate, read, edit or execute existing jobs.

## Scope

Only explicitly configured, allowlisted, exact direct peers of a single agent on the default account qualify. Requires per-channel-peer or per-account-channel-peer DM sessions. The plugin compares the inbound agent session, channel, account and sender against configuration, checks the direct binding and channel allowlist, and uses only the configured peer for delivery. A matching session by itself is not enough. Do not configure an untrusted transport or a shared DM identity. This is a trusted Gateway plugin, not OS-level isolation.

Example plugin entry under `plugins.entries` (synthetic values):

```json
{
  "dm-reminders": {
    "enabled": true,
    "config": {
      "routes": [
        {
          "agentId": "helper",
          "channel": "whatsapp",
          "accountId": "default",
          "senderId": "+12025550102",
          "timeZone": "America/Los_Angeles"
        }
      ]
    }
  }
}
```

The operator must separately allow the peer in the channel allowlist and bind that direct peer to the agent. This plugin does not configure that access.

## Messages

- Remind me in 20 minutes to stretch
- Remind me every 2 hours to drink water
- Remind me at 2027-02-10T09:00-08:00 to return the book
- My reminders
- Change reminder 12ab34cd in 45 minutes to stretch
- Cancel reminder 12ab34cd

These are exact message forms, not model-generated tasks. Unsupported forms pass through to the existing assistant. Do not assume scheduling succeeded without an acknowledgement with an ID and due time. 12 reminders per route. Intervals use elapsed time, not wall-clock calendar rules. Minimum repeat is 15 minutes. No shell, account access, URL fetch, dynamic recipient, attachment or LLM execution.

The service persists items in the plugin store. A conditional write claims each due item before calling the durable text delivery API. Missed repeat intervals coalesce. A crash between claiming and sending can leave an item marked delivery unconfirmed. The service does not automatically retry an ambiguous send. Check the chat before editing or canceling the item. A cancellation cannot recall an in-flight send. Removing the configured route or channel authorization stops new claims, not previously dispatched delivery. Re-enabling a route can reactivate its stored reminders. Disabling the plugin stops its service without deleting plugin state.

## Validation

Run the focused integration suite with the OpenClaw SDK and isolated state. Tests substitute an in-memory outbound collector; they do not send channel messages. Real channel validation requires an authorized test peer.
