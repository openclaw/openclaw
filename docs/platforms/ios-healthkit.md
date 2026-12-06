---
summary: "Enable and invoke privacy-gated HealthKit summaries from an iOS node"
read_when:
  - Enabling HealthKit summaries on an iOS node
  - Invoking health.summary or troubleshooting missing health metrics
  - Reviewing what health data can leave an iOS device
title: "HealthKit summaries"
---

# HealthKit summaries

OpenClaw can request a read-only summary of the current calendar day from a
connected iPhone or iPad node. The device computes the aggregate on-device and returns
only steps, sleep duration, average resting heart rate, and workout
count/duration. Individual HealthKit samples, sources, metadata, clinical
records, background ingestion, and writes are not supported.

This feature is off by default. It requires separate consent on the iOS device and
authorization on the Gateway.

## Requirements

- An iPhone or iPad running the OpenClaw iOS app where HealthKit reports health data as
  available.
- A connected and approved iOS node. See [iOS app setup](/platforms/ios).
- A current Gateway that can reach the iOS node.
- Readable Health data for any metrics you expect to see. An Apple Watch can
  contribute data to the Apple Health store, but the OpenClaw watchOS app is
  not required for HealthKit summaries.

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

`health.summary` is classified as privacy-heavy and is never allowed by the
iOS platform default. An entry in `gateway.nodes.commands.deny` overrides the
allow entry. See [Node command policy](/nodes/command-policy#command-policy).

### 2. Enable sharing on the iOS device

In the iOS app:

1. Open **Settings** and tap the toolbar's **Device** button. In the native
   fallback (offline, Limited access, or no embedded Dashboard), open
   **Device Settings** instead.
2. Turn on **Health summaries**.
3. Read the disclosure, then choose which Health categories OpenClaw may read
   in Apple's permission sheet.

The switch records your explicit OpenClaw sharing choice. It does not claim
that Apple granted every requested category.

Enabling Health summaries adds `health.summary` to the node's declared command
surface. Approve the resulting node pairing update:

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
```

Then verify that the connected iOS device exposes an effective `health.summary`
command:

```bash
openclaw nodes describe --node "<iOS device name>"
```

## Request today's summary

Only `today` is supported. It covers local midnight through the request time,
using the iOS device's current calendar and time zone.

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

Metric fields are optional and are omitted when HealthKit returns no readable
value. Sleep stages and overlapping sources are merged before duration is
calculated, so the same minute is not counted twice.

## Privacy behavior

- Aggregation happens on the iOS device. Raw samples do not leave the device.
- The requested aggregate leaves the device through your Gateway. When an agent
  requests it, the aggregate reaches the configured AI provider and may remain
  in chat history. A direct CLI invocation returns it to the CLI operator.
- OpenClaw requests read access only. It cannot add or modify Health data.
- OpenClaw reads HealthKit only when `health.summary` is invoked. There is no
  background health ingestion.
- HealthKit deliberately does not reveal whether read access was denied. A
  missing metric can mean denied access, no matching samples, or an unavailable
  data type. OpenClaw cannot distinguish those cases.
- The summary is for personal health and fitness context, not diagnosis or
  medical advice.

To stop sharing, turn off **Health summaries** in the same place.
The iOS device then removes the Health capability and `health.summary` command from its node
surface. You can also remove `health.summary` from
`gateway.nodes.commands.allow` to close the Gateway side of the gate.

## Troubleshooting

### Command is not declared by the node

Confirm Apple Health summaries are enabled in the iOS app and the device is connected.
Run `openclaw nodes pending` and approve any capability update, then inspect
`openclaw nodes describe --node "<iOS device name>"` again.

### Command requires explicit opt-in

Add `health.summary` to `gateway.nodes.commands.allow`. Also check that
`gateway.nodes.commands.deny` does not contain it; the deny list wins.

### `HEALTH_ACCESS_DISABLED`

The app-side sharing switch is off. Turn on **Health summaries** under
**Settings** -> **Permissions** on the iOS device.

### Summary succeeds but metrics are missing

Open Apple's Health app and confirm that data exists for today. Review
OpenClaw's access in Apple's Health settings, but do not treat an empty result
as proof that access was denied: HealthKit intentionally hides that distinction.

### Older ranges fail

The command accepts only `{"period":"today"}`. Multi-day and historical
summaries are not supported.

## Design review: informed consent and downstream data handling

**Design only; no remediation is implemented by this section.** The behavior
above remains the current contract. This proposal preserves the default-off
HealthKit feature and its two existing gates. It does not authorize disabling
HealthKit, changing Gateway permissions, or promising new retention guarantees.

### Observed owners and data paths

The source baseline for this review is
`f9219a19cc17153b8d302b50a5452dec8277dc3a`. Paths below are relative to the repository.

| Owner                                                                     | Observed behavior                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/ios/Sources/Health/HealthSummaryService.swift`                      | `HealthAuthorization` stores the sharing choice under `health.summary.enabled`; requests read-only HealthKit categories. `HealthSummaryService` computes today's aggregate. The flag is not evidence that Apple granted each category. |
| `apps/ios/Sources/Settings/DeviceSettings/IOSDeviceSettingsConsent.swift` | The Health disclosure already names the four categories, aggregate-only transfer, configured AI provider, and possible chat-history persistence.                                                                                       |
| `apps/ios/Sources/Settings/DeviceSettings/IOSDeviceSettingsActions.swift` | Enabling runs the Health authorization path; disabling clears the sharing choice. The returned flag asks the Device Settings bridge to refresh registration.                                                                           |
| `apps/ios/Sources/Model/NodeAppModel.swift`                               | `handleHealthInvoke` decodes the request and returns the summary as a node invocation result. A direct CLI result and an agent tool result have different subsequent consumers.                                                        |
| `src/gateway/node-command-policy.ts`                                      | `health.summary` is privacy-heavy and requires explicit Gateway allowlisting. This is not consent from the person whose Health store is read.                                                                                          |
| `apps/ios/Sources/Push/PushRelayClient.swift`                             | Relay registration sends installation and app identity, APNs token, Gateway identity, App Attest proof, and app transaction proof. This is a separate delivery path, not the Health summary invocation path.                           |
| `apps/ios/Sources/Push/PushBuildConfig.swift`                             | The App Store build selects the hosted relay; local and sandbox build modes have different routing.                                                                                                                                    |
| `apps/ios/Sources/Push/PushEnrollmentConsent.swift`                       | Push disclosure acceptance is a separate stored choice. It is not Health or AI-provider consent.                                                                                                                                       |

An agent-requested aggregate can become a tool result in model context, retained
conversation history, and later context sent to configured providers. User or
agent actions may also copy it into messages, exports, or other tools. The iOS
sharing switch does not erase those copies. Direct CLI invocation returns data
to the operator without itself requiring an AI-provider call. Do not describe
all invocations as exclusively local or all invocations as necessarily sent to AI.

The [relay registration flow](/platforms/ios#relay-backed-push-for-official-builds)
has separate recipients and proof material. The inspected registration payload
has no Health fields. That does not establish that arbitrary later notification
content cannot contain sensitive text. Before making a stronger claim, inspect
notification construction and relay/APNs payloads with synthetic data.

### Gaps and decisions required

The current disclosure is useful but is not a recipient-specific account of
where data can go. A local sharing boolean does not record a versioned disclosure
or the Gateway/provider context accepted by the person. No blanket promise of
provider deletion, zero retention, no training, or encryption beyond each verified
transport follows from the iOS code. The relay client's registration request also
does not prove the hosted service's storage or deletion policy.

Before implementation, product, privacy, and the owning service maintainers must
record these decisions:

1. **Permitted Health use.** Confirm that the proposed AI use and recipients are
   allowed under Apple's current HealthKit and App Review requirements. Retain
   the personal health/fitness purpose and non-diagnostic limitation; reject
   advertising, profiling, resale, or unrelated secondary use. If a proposed use
   cannot meet the applicable terms, bring the feature-scope decision back to the
   owner rather than silently removing HealthKit or shipping an unsupported claim.
2. **Disclosure and consent boundary.** Choose the Gateway/provider information
   available before sharing, how unknown or operator-changeable recipients are
   explained, and what material change requires a new choice. A recommended design
   binds a local disclosure version to the relevant destination context, with a
   visible review/withdraw action. Storage shape and migration need separate
   review. Do not add repeated tool-time authority checks to the Gateway.
3. **Data handling ownership.** The Gateway operator owns local history and
   configured exports; external providers own their processing terms; the hosted
   relay owner owns delivery/proof data. Each must supply verified retention,
   deletion, access, and support information before final privacy text and store
   data declarations are approved. Unknown periods stay explicitly unknown.
4. **Withdrawal and existing copies.** Define how the app distinguishes stopping
   future Health reads from deleting local caches, Gateway transcripts, exports,
   provider copies, and relay records. Do not imply revoking Health access or
   disconnecting a device deletes those independent records.

### Adjacent iOS metadata needs a separate decision

`apps/ios/Sources/Device/DeviceStatusService.swift` includes raw system uptime and
total/free/used disk capacity in the status payload returned through
`NodeAppModel`. `apps/ios/Sources/Voice/RealtimeTalkRelaySession.swift` timestamps
captured audio with system uptime; the shared
`apps/shared/OpenClawKit/Sources/OpenClawKit/RealtimeTalkRelaySession.swift`
passes that timestamp to the audio sender. These are not HealthKit aggregates.
Neither Health consent nor privacy-policy wording makes an exported value an
internal-only use of an Apple required-reason API.

The iOS and realtime protocol owners must choose to remove/minimize these exports
(for example, assess stream-relative audio timing), or establish an applicable
Apple-approved reason for the actual use before claiming compliance. In
particular, an internal-only system-boot-time reason such as `35F9.1` cannot
justify sending raw uptime outside the app. Inventory disk-space reasons
separately. Any wire-contract change requires its own approval and consumer
compatibility review; this design changes neither the payload nor the manifest.
Acceptance must inspect outgoing device status and audio payloads on the chosen
implementation, not only the privacy manifest or consent text.

### Proposed implementation and acceptance evidence

After those decisions, update the existing Device Settings consent owner rather
than create a second consent screen. Keep the native fallback and embedded
Dashboard paths equivalent. Explain the aggregate fields, named destinations
where known, downstream history/provider handling, purpose, withdrawal limits,
and a reachable privacy policy before the affirmative action. Keep push enrollment
separate and disclose its actual proof and delivery recipients. General AI input
consent should cover text, attachments, and voice as well as Health-derived context;
Health consent must not be inferred from general AI acceptance.

Implementation review must include these observable cases:

- First enable, cancel, unavailable HealthKit, and partial/denied category reads:
  no new sharing choice on cancellation; no inference of granted read permission.
- Native fallback and Dashboard settings: same disclosure and default-off choice;
  a Gateway allow entry alone cannot enable device-side sharing.
- Accepted Health request with synthetic samples: correct aggregate and time zone,
  no raw samples, sources, or metadata in the node result; separately inspect CLI
  output and an agent/provider request plus saved history to prove actual recipients.
- Disable and re-enable, restart, Gateway change, and provider-context change:
  preserve or renew consent according to the approved rule; disabling stops future
  reads without claiming to retract completed transfers or delete remote copies.
- Push consent declined/accepted: inspect registration and notification payloads
  separately from the Health tool result. Verify the privacy text against the
  hosted relay owner's documented handling, not only a client-side test.
- Final privacy-policy and store-data answers: reconcile every declared recipient,
  purpose, and retention/deletion statement with service-owner evidence. Use only
  synthetic Health data and redacted artifacts in review.

These are acceptance requirements for a later implementation, not passing tests
or a finding that the current build is ready for store submission.

## Related

- [iOS app](/platforms/ios)
- [Nodes](/nodes)
- [Gateway configuration reference](/gateway/config-gateway#gateway)
- [Security audit](/gateway/security)
