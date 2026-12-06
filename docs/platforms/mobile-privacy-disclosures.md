---
summary: "Review mobile data flows before publishing privacy policy and store disclosure changes"
read_when:
  - Updating mobile privacy disclosures
  - Completing App Privacy or Data safety questionnaires
title: "Mobile privacy disclosure review"
---

# Mobile privacy disclosure review

This is an engineering handoff for privacy review, **not a replacement privacy
policy or a claim of store compliance**. Publish approved changes through the
owner of [the public policy](https://openclaw.ai/privacy), then check both store
listings and in-app links. Do not treat merging this page as updating that site.

The public policy inspected on December 2, 2026 (effective November 25, 2026)
omits HealthKit and the official iOS hosted push relay, and says current Android
builds do not request SMS read permissions. Recheck the live page before editing it.

## Source-backed corrections to review

### Android distribution channels

The Play and sideload variants differ. The current
`apps/android/app/src/thirdParty/AndroidManifest.xml` declares
`SEND_SMS`, `READ_SMS`, `READ_CALL_LOG`, background location and media
permissions. The common manifest does not declare SMS or call-log permissions.

Proposed wording for review:

> The Android capabilities available to you depend on where you installed the
> app. The direct-distribution build can request SMS, call-log, background
> location, and media permissions for optional features. These permissions are
> separate from the Google Play build. Granting a permission allows access;
> whether information leaves the device depends on the feature you use and the
> Gateway and services you configure.

This replaces blanket "no SMS read permissions" statements in both the data
inventory and the "what we do not do" section. Verify the actual distributed
artifacts and feature flows before adopting it. Do not promise that permission
presence proves collection, or that absence from one manifest proves absence
from every shipped artifact.

### Health summaries

[HealthKit summaries](/platforms/ios-healthkit) documents optional read-only
on-device aggregation of today's steps, sleep duration, resting heart rate, and
workout count/duration. Requested aggregates leave the device through the
configured Gateway; an agent can forward them to its AI provider and retain them
in chat history. A CLI caller can receive them directly. Raw samples and writing
Health data are not supported by that documented command.

Proposed wording for review:

> If you enable Health summaries on iOS and authorize the corresponding Gateway
> command, OpenClaw can read supported Health categories to calculate summaries
> you request. The requested summary is sent to your Gateway. When requested by
> an AI assistant, it may also reach the assistant's configured provider and
> remain in conversation history. Device aggregation does not mean the summary
> stays on your device.

Privacy and product owners must identify the permitted recipients and purposes,
the consent shown before transfer, and actual retention/deletion controls. Do
not promise a retention period, no training, or provider-specific deletion
without evidence. A general provider disclaimer or Apple's permission sheet
does not settle the third-party AI consent question.

### Official iOS push relay

[The iOS push flow](/platforms/ios#relay-backed-push-for-official-builds) documents a hosted relay
for official distribution. The relay handles the raw APNs token and sends the
final push; the paired Gateway does not store the raw APNs token on that path.

The policy's blanket "does not offer a hosted service" and "does not receive
the data your gateway handles" statements need a scoped explanation of this
service, not just a new bullet elsewhere. Distinguish user-run Gateway content
from relay processing. Before publishing, the relay operator must confirm:

- The controller/operator and service purpose.
- Exact registration, attestation, routing and push-payload fields processed.
- What reaches Apple, what is logged, and retention/deletion periods.
- What happens when the user disconnects or reinstalls.

Do not describe all push data as anonymous or claim no content reaches the
relay without checking actual payloads and logs.

## Reconciliation workflow

1. Privacy owner reviews the corrections and unresolved claims above against
   the candidate's device, Gateway, relay and provider traces.
2. Website owner publishes the approved policy. Record the resulting public URL
   and effective version; this repository does not publish `openclaw.ai/privacy`.
3. Mobile owners align in-app disclosure and consent with that published policy.
   Changing recipients is a consent-design question, not merely copy editing.
4. Release owner independently updates Apple App Privacy and Play Data safety.
   Classify processing under each store's definitions; manifest access alone
   does not determine collection/sharing answers.
5. Verify all links and run the
   [mobile store release checklist](/platforms/mobile-store-release-readiness).

Keep this handoff free of credentials and real user data. Source changes do not
authorize changes to console declarations or a store submission.
