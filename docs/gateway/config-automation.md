---
summary: "Automation config under cron plus the media model template variable surface"
read_when:
  - Scheduling a cron automation
  - Configuring automation failure alerts
  - Looking up media model template variables
title: "Configuration — automations and media template variables"
---

`cron.*` controls scheduled automations. This page also lists the template variables for media model commands. For other keys, see [Configuration reference](/gateway/configuration-reference).

## Automations (`cron`)

```json5
{
  cron: {
    enabled: true,
    triggers: {
      enabled: true,
    },
    announce: {
      inspectLinks: "always", // "always", "errors", or "never"
    },
    webhookToken: "replace-with-dedicated-token", // optional bearer token for outbound webhook auth
    webhookSsrfPolicy: {
      allowedHostnames: ["127.0.0.1"], // optional exact exception for a trusted receiver
    },
    sessionRetention: "24h", // duration string ("0h" disables) or false
  },
}
```

| Key                     | Default  | Description                                                                                                                              |
| ----------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`               | `true`   | Run stored automations. `false` pauses all of them without deleting any.                                                                 |
| `skipMissedJobs`        | `false`  | At startup, skip missed recurring runs and wait for the next one. One-time jobs still catch up.                                          |
| `labelResults`          | `false`  | Start each announced result with a `[job name]` line, or the job id when it has no name.                                                 |
| `triggers.enabled`      | `true`   | Run condition triggers, script payloads, stream schedules, and event sources.                                                            |
| `announce.inspectLinks` | `always` | Control UI run links in announcements: `always`, failure alerts only (`errors`), or `never`.                                             |
| `retiredJobRetention`   | `30d`    | Positive duration from retirement to removal of a disabled temporary automation. Paused and lasting jobs and run history are unaffected. |
| `sessionRetention`      | `24h`    | How long to keep completed isolated run sessions and archived transcripts of deleted automations. `false` or `"0h"` disables pruning.    |
| `webhookToken`          | unset    | Bearer token for jobs with `delivery.mode: "webhook"`. When unset, no auth header is sent.                                               |
| `webhookSsrfPolicy`     | unset    | Network policy for all automation webhooks. See below.                                                                                   |
| `delivery`              | unset    | Default result destination.                                                                                                              |
| `failureAlert`          | unset    | Failure alert policy and destination.                                                                                                    |
| `agents`, `creators`    | unset    | Default destinations for one agent's or one person's jobs.                                                                               |

Other keys are rejected. `openclaw doctor --fix` removes the retired `cron.webhook` key. Set `delivery.mode: "webhook"` and `delivery.to` on each job instead, or `delivery.completionDestination` to also keep the announcement.

Run history is kept for 7 days (24 hours for `lost` runs), up to 2,000 rows per job.

`webhookSsrfPolicy` blocks private and internal targets by default:

- `allowedHostnames`: exact exceptions. Prefer this.
- `blockedHostnames`: hosts to deny, checked before the allow rules. `*.example.com` does not cover `example.com`. Add both if you need both.
- `dangerouslyAllowPrivateNetwork: true`: allow all private targets. Use it only for trusted receivers.
- `allowRfc2544BenchmarkRange`, `allowIpv6UniqueLocalRange`: allow the address ranges that fake-IP proxies use.

### `cron.delivery`, `cron.agents`, and `cron.creators`

```json5
{
  cron: {
    // Gateway-wide default for jobs that name no route of their own
    delivery: { channel: "telegram", to: "-100123456789", threadId: 1 },
    failureAlert: { channel: "telegram", to: "-100123456789:topic:1" },
    agents: {
      // Jobs owned by this agent use these instead of the Gateway-wide routes
      ops: {
        delivery: { channel: "telegram", to: "-100123456789", threadId: 2 },
        failureAlert: { channel: "telegram", to: "-100123456789:topic:2" },
      },
    },
    creators: {
      // Jobs created by this Gateway profile use these over agent and Gateway-wide routes
      "profile-id": {
        delivery: { channel: "telegram", to: "-100123456789", threadId: 3 },
        failureAlert: { channel: "telegram", to: "-100123456789:topic:3" },
      },
    },
  },
}
```

- `delivery` needs `to`. `channel`, `threadId`, and `accountId` are optional. It applies to `announce` jobs that name no route of their own, and replaces the remembered chat for them. Jobs with mode `"none"` or `"webhook"` never use it.
- `agents.<agentId>` applies to jobs that agent owns.
- `creators.<profileId>` applies to jobs that person created, directly or by asking an agent. The key is the exact Gateway profile id. Jobs with no recorded creator do not use it.
- `failureAlert` under `agents` and `creators` accepts only `mode`, `channel`, `to`, `threadId`, and `accountId`. Setting one turns alerts on for those jobs. `cron.failureAlert.enabled: false` still turns off inherited alerts.

Routes are used in this order. The first match among entries 2 to 4 is used whole, not merged with the others.

1. The job's own route. For failure alerts, fields set in its `failureAlert` or `delivery.failureDestination` override the default below.
2. `creators.<profileId>`
3. `agents.<agentId>`
4. `cron.delivery` or `cron.failureAlert`
5. The remembered chat for results, or the job's own result destination for alerts

Defaults resolve when a job runs, so editing them redirects every job that relies on them.

Config validation rejects these routes when `channel` names no installed channel plugin. An unknown `cron.failureAlert.channel` only warns. It also rejects `agents` keys that mean the same agent, such as `ops` and `OPS`.

### `cron.failureAlert`

```json5
{
  cron: {
    failureAlert: {
      enabled: false,
      after: 2,
      cooldownMs: 3600000,
      includeSkipped: false,
      mode: "announce",
      channel: "last",
      to: "channel:C1234567890",
      accountId: "main",
    },
  },
}
```

Jobs with a known failure route send alerts by default, from the first failure
and at most once an hour. Set this object to change that or to turn alerts on for
jobs without a route.

| Key              | Default      | Description                                                                                               |
| ---------------- | ------------ | --------------------------------------------------------------------------------------------------------- |
| `enabled`        | unset        | `false` turns off alerts except on jobs with their own `failureAlert`. `true` turns them on for all jobs. |
| `after`          | `1`          | Consecutive failures before an alert.                                                                     |
| `cooldownMs`     | `3600000`    | Minimum time between alerts for the same job.                                                             |
| `includeSkipped` | `false`      | Count consecutive skipped runs as failures for alerts.                                                    |
| `mode`           | `"announce"` | `"announce"` sends a channel message. `"webhook"` posts to `to`.                                          |
| `channel`        | unset        | Channel for announcements. `"last"` uses the last known channel.                                          |
| `to`             | unset        | Announce target or webhook URL. Required for webhooks.                                                    |
| `accountId`      | unset        | Channel account that sends the alert.                                                                     |

Settings on one job:

- `failureAlert: false` turns off its alerts. A `failureAlert` object turns them on and tunes them.
- `delivery.failureDestination` sets where its alerts go. It requires `sessionTarget: "isolated"` or primary delivery by webhook.
- `delivery.bestEffort: true` suppresses inherited alerts, but not the job's own `failureAlert`.

If a run succeeds but its required delivery fails, you get an alert only when a separate failure destination exists.

`openclaw doctor --fix` merges the retired `cron.failureDestination` into this block.

See [Automation delivery](/automation/cron-jobs/delivery#default-destinations) and [Automations](/automation/cron-jobs).

## Media model template variables

Template placeholders expanded in `tools.media.models[].args`:

| Variable                    | Description                                       |
| --------------------------- | ------------------------------------------------- |
| `{{Body}}`                  | Full inbound message body                         |
| `{{RawBody}}`               | Raw body (no history/sender wrappers)             |
| `{{BodyStripped}}`          | Body with group mentions stripped                 |
| `{{From}}`                  | Sender identifier                                 |
| `{{To}}`                    | Destination identifier                            |
| `{{MessageSid}}`            | Channel message id                                |
| `{{SessionId}}`             | Current session UUID                              |
| `{{IsNewSession}}`          | `"true"` when new session created                 |
| `{{AttachmentUrl}}`         | Current attachment URL or provider reference      |
| `{{AttachmentPath}}`        | Current attachment local path                     |
| `{{AttachmentContentType}}` | Current attachment MIME content type              |
| `{{AttachmentDir}}`         | Directory containing `AttachmentPath`             |
| `{{AttachmentIndex}}`       | Zero-based source fact index                      |
| `{{Transcript}}`            | Audio transcript                                  |
| `{{Prompt}}`                | Resolved media prompt for CLI entries             |
| `{{MaxChars}}`              | Resolved max output chars for CLI entries         |
| `{{ChatType}}`              | `"direct"` or `"group"`                           |
| `{{GroupSubject}}`          | Group subject (best effort)                       |
| `{{GroupMembers}}`          | Group members preview (best effort)               |
| `{{SenderName}}`            | Sender display name (best effort)                 |
| `{{SenderE164}}`            | Sender phone number (best effort)                 |
| `{{Provider}}`              | Provider hint (whatsapp, telegram, discord, etc.) |

The older `{{MediaPath}}`, `{{MediaUrl}}`, `{{MediaType}}`, and `{{MediaDir}}`
names still work but are deprecated. Use the `Attachment*` variables.
