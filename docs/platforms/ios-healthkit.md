---
summary: "Enable and invoke privacy-gated HealthKit summaries from an iOS node"
read_when:
  - Enabling HealthKit summaries on an iOS node
  - Invoking health.summary or troubleshooting missing health metrics
  - Reviewing what health data can leave an iOS device
title: "HealthKit summaries"
---

OpenClaw can request a read-only summary of today's health data from a connected iPhone
or iPad. It returns only steps, sleep duration, average resting heart rate, and
workout count and duration. It cannot return individual samples or clinical records, or
write Health data.

This feature is off by default. It requires separate consent on the iOS device and
authorization on the Gateway.

## Requirements

- An iPhone or iPad with the OpenClaw iOS app and Apple Health data.
- A connected and approved iOS node. See [iOS app setup](/platforms/ios).
- An Apple Watch can add data to Apple Health, but you do not need the OpenClaw Watch app.

## Enable access

### 1. Authorize the Gateway command

Add `health.summary` to the existing `gateway.nodes.commands.allow` array in
`openclaw.json`. Preserve any commands already present:

```json5
{
  gateway: {
    nodes: {
      commands: { allow: ["health.summary"] },
    },
  },
}
```

`health.summary` is never allowed by default. An entry in `gateway.nodes.commands.deny`
overrides the allow entry. See [Node command policy](/nodes/command-policy#command-policy).

### 2. Enable sharing on the iOS device

In the iOS app:

1. Open **Settings** and tap the toolbar's **Device** button. In the native
   fallback (offline, Limited access, or no embedded Dashboard), open
   **Device Settings** instead.
2. Turn on **Health summaries**.
3. Read the disclosure, then choose which Health categories OpenClaw may read
   in Apple's permission sheet.

Then approve the node pairing update:

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
```

Check that the device now lists `health.summary`:

```bash
openclaw nodes describe --node "<iOS device name>"
```

## Request today's summary

Only `today` is supported: local midnight until the request, in the iOS device's time
zone.

```bash
openclaw nodes invoke \
  --node "<iOS device name>" \
  --command health.summary \
  --params '{"period":"today"}' \
  --json
```

Agents can call the same command with the `nodes` tool:

```json
{
  "action": "invoke",
  "node": "<iOS device name>",
  "invokeCommand": "health.summary",
  "invokeParamsJson": "{\"period\":\"today\"}"
}
```

The summary payload contains:

| Field                    | Meaning                                       |
| ------------------------ | --------------------------------------------- |
| `period`                 | Always `today`                                |
| `startISO`               | Local start of day, encoded as an ISO instant |
| `endISO`                 | Request time, encoded as an ISO instant       |
| `timeZoneIdentifier`     | iOS device time-zone identifier               |
| `stepCount`              | Rounded cumulative steps                      |
| `sleepDurationMinutes`   | Deduplicated asleep time, clipped to today    |
| `restingHeartRateBpm`    | Average resting heart rate                    |
| `workoutCount`           | Workouts that started today                   |
| `workoutDurationMinutes` | Total duration of those workouts              |

A metric is omitted when HealthKit returns no readable value.

## Privacy behavior

- Totals are calculated on the iOS device. Raw samples do not leave it.
- The summary goes through your Gateway. When an agent requests it, it reaches the
  configured AI provider and may stay in chat history.
- OpenClaw reads HealthKit only when `health.summary` is invoked, never in the background.
- HealthKit does not reveal whether read access was denied. A missing metric can mean
  denied access, no data, or an unavailable data type.
- The summary is not diagnosis or medical advice.

To stop sharing, turn off **Health summaries** in the same place. You can also remove
`health.summary` from `gateway.nodes.commands.allow`.

## Troubleshooting

### Command is not declared by the node

Confirm that **Health summaries** is on and the device is connected. Run
`openclaw nodes pending`, approve any update, then check
`openclaw nodes describe --node "<iOS device name>"` again.

### Command requires explicit opt-in

Add `health.summary` to `gateway.nodes.commands.allow`. Also check that
`gateway.nodes.commands.deny` does not contain it; the deny list wins.

### `HEALTH_ACCESS_DISABLED`

The app-side switch is off. [Turn on **Health summaries**](#2-enable-sharing-on-the-ios-device)
on the iOS device.

### Summary succeeds but metrics are missing

Open Apple's Health app and confirm that data exists for today. Then review OpenClaw's
access in Apple's Health settings.

### Older ranges fail

The command accepts only `{"period":"today"}`. Multi-day and historical
summaries are not supported.

## Related

- [iOS app](/platforms/ios)
- [Nodes](/nodes)
- [Gateway configuration reference](/gateway/config-gateway#gateway)
- [Security audit](/gateway/security)
