---
summary: "Which time zone OpenClaw uses for messages, prompts, reminders, and tools"
read_when:
  - You are changing how timestamps are shown to the model or users
  - You are debugging time formatting in messages or system prompt output
title: "Date and time"
---

OpenClaw uses the **user timezone** for message timestamps, system events, and the date it gives the agent. Set it with `agents.defaults.userTimezone`. When unset, OpenClaw uses the host timezone.

When the agent needs the exact current time, it runs the `session_status` tool if available.

<a id="configure-user-timezone" />

## Set the user timezone

```json5
{
  agents: {
    defaults: {
      userTimezone: "America/Chicago",
    },
  },
}
```

Use an IANA timezone such as `America/Chicago`, `Europe/Vienna`, or `Asia/Tokyo`.

## Reminders in shared chats

In a group, channel, or shared webchat, "tomorrow at nine" means the sender's local time. Web browsers and Microsoft Teams can report the sender's zone. If it is unknown, the agent asks. A solo chat uses the user timezone. A zone you name in the message always wins.

## Message envelopes (local by default)

Inbound messages reach the agent with a weekday and a timestamp:

```
[WhatsApp +1555 Mon 2026-01-05 16:26:34 PST] message text
```

In a shared chat, a message uses the sender's zone when it is known. A follow-up can also show the time since the previous message:

```
[WhatsApp +1555 +30s Sun 2026-01-18 00:20:12 CST] follow-up
```

<a id="examples" />

<a id="system-prompt-temporal-context" />

## Runtime context: date and time zone

Each turn tells the agent the date and time zone, but not the time:

```
Current date: 2026-01-05
Time zone: America/Chicago
```

In a shared chat, this is the sender's date and zone when the message arrived.

## System event lines (local by default)

System events in the agent's context use the user timezone:

```
System: [2026-01-12 12:19:17 PST] Model switched.
```

## Time format detection

Displayed times follow the 12-hour or 24-hour setting of the operating system on macOS and Windows. Elsewhere, they follow the locale. Restart OpenClaw after changing the setting.

<a id="tool-payloads-+-connectors-raw-provider-time-+-normalized-fields" />

## Tool payloads + channel plugins (raw provider time + normalized fields)

Channel tools return **provider-native timestamps** and add normalized fields for consistency:

- `timestampMs`: epoch milliseconds (UTC)
- `timestampUtc`: ISO 8601 UTC string

The provider's own timestamp fields are kept as they are, and their format differs between channels. Convert `timestampUtc` when you need local time.

## Related docs

- [System Prompt](/concepts/system-prompt)
- [Timezones](/concepts/timezone)
- [Messages](/concepts/messages)
