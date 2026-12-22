---
summary: "Per-recipient Matrix push rules for quiet finalized preview edits"
read_when:
  - Setting up Matrix quiet streaming for self-hosted Synapse or Tuwunel
  - Users want notifications only on finished blocks, not on every preview edit
title: "Matrix push rules for quiet previews"
---

With `channels.matrix.streaming.mode: "quiet"`, OpenClaw edits one preview message without notifying anyone. It marks the finished message with `content["com.openclaw.finalized_preview"] = true`. To get a notification for finished messages, each recipient needs a push rule that matches this marker. This page shows how to install it on a self-hosted homeserver. The rule also works with `streaming.mode: "progress"`.

If you only want stock Matrix notification behavior, use `streaming.mode: "partial"` or leave streaming off. See [Matrix message behavior](/channels/matrix/messaging#streaming-previews).

## Prerequisites

- recipient user = the person who should receive the notification
- bot user = the OpenClaw Matrix account that sends the reply
- use the recipient user's access token for the API calls below
- match `sender` in the push rule against the bot user's full MXID
- the recipient must already receive normal Matrix push notifications

## Steps

<Steps>
  <Step title="Configure quiet previews">

```json5
{
  channels: {
    matrix: {
      streaming: { mode: "quiet" },
    },
  },
}
```

  </Step>

  <Step title="Get the recipient's access token">
    Reuse an existing client session token where possible. To mint a fresh one:

```bash
curl -sS -X POST \
  "https://matrix.example.org/_matrix/client/v3/login" \
  -H "Content-Type: application/json" \
  --data '{
    "type": "m.login.password",
    "identifier": { "type": "m.id.user", "user": "@alice:example.org" },
    "password": "REDACTED"
  }'
```

    Replace `https://matrix.example.org` with your homeserver base URL and
    `@alice:example.org` with the recipient's MXID. Export the `access_token`
    from the response as `USER_ACCESS_TOKEN`; the remaining steps read it:

```bash
export USER_ACCESS_TOKEN="<access_token from the login response>"
```

  </Step>

  <Step title="Verify pushers exist">

```bash
curl -sS \
  -H "Authorization: Bearer $USER_ACCESS_TOKEN" \
  "https://matrix.example.org/_matrix/client/v3/pushers"
```

If no pushers come back, fix normal Matrix push delivery for this account before continuing.

  </Step>

  <Step title="Install the override push rule">
    Install a rule that matches the finalized-preview marker plus the bot MXID as sender:

```bash
curl -sS -X PUT \
  "https://matrix.example.org/_matrix/client/v3/pushrules/global/override/openclaw-finalized-preview-botname" \
  -H "Authorization: Bearer $USER_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{
    "conditions": [
      { "kind": "event_match", "key": "type", "pattern": "m.room.message" },
      {
        "kind": "event_property_is",
        "key": "content.m\\.relates_to.rel_type",
        "value": "m.replace"
      },
      {
        "kind": "event_property_is",
        "key": "content.com\\.openclaw\\.finalized_preview",
        "value": true
      },
      { "kind": "event_match", "key": "sender", "pattern": "@bot:example.org" }
    ],
    "actions": [
      "notify",
      { "set_tweak": "sound", "value": "default" },
      { "set_tweak": "highlight", "value": false }
    ]
  }'
```

    Replace before running:

    - `https://matrix.example.org`: your homeserver base URL
    - `$USER_ACCESS_TOKEN`: the recipient user's access token
    - `openclaw-finalized-preview-botname`: a rule ID unique per bot per recipient (pattern: `openclaw-finalized-preview-<botname>`)
    - `@bot:example.org`: your OpenClaw bot MXID, not the recipient's

  </Step>

  <Step title="Verify">

```bash
curl -sS \
  -H "Authorization: Bearer $USER_ACCESS_TOKEN" \
  "https://matrix.example.org/_matrix/client/v3/pushrules/global/override/openclaw-finalized-preview-botname"
```

Then test a streamed reply. In quiet mode the room shows a quiet draft preview and notifies once the block or turn finishes.

  </Step>
</Steps>

To remove the rule later, `DELETE` the same rule URL with the recipient's token.

## Multi-bot notes

Create one rule per bot, each with its own rule ID and `sender`. Running `PUT` again with the same ID updates that rule.

Media replies and final texts that mention someone are sent as normal notifying messages and do not need the rule.

## Homeserver notes

<AccordionGroup>
  <Accordion title="Synapse">
    No `homeserver.yaml` change is needed. Behind a reverse proxy or workers, make sure `/_matrix/client/.../pushrules/` reaches Synapse and that the pusher workers are healthy.

    The rule needs the `event_property_is` condition, added to Synapse in 2023. Older releases accept the rule but never match it. Upgrade Synapse if no notification arrives.

  </Accordion>

  <Accordion title="Tuwunel">
    No Tuwunel config is needed. If notifications disappear while the user is active on another device, check whether `suppress_push_when_active` is enabled.

  </Accordion>
</AccordionGroup>

## Related

- [Matrix channel setup](/channels/matrix)
- [Streaming concepts](/concepts/streaming)
