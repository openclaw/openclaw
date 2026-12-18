---
summary: "Verify mobile data flows before changing privacy disclosures"
read_when:
  - Reviewing mobile privacy disclosures
  - Completing Apple App Privacy or Play Data safety questionnaires
title: "Mobile privacy disclosure review"
---

Use this guide to compare a mobile release candidate's data flows with
[OpenClaw's public privacy policy](https://openclaw.ai/privacy), in-app disclosure,
and store declarations. Privacy and product owners review recipient, purpose,
consent, retention, and deletion claims before the website owner publishes policy
changes or release owners update store declarations.

## Android distribution

The Android project has separate Play and `thirdParty` phone variants. The
`thirdParty` manifest declares SMS, call-log, media, and background location
permissions. Its SMS handler can request SMS read permission and query messages.
The Play variant's SMS handler returns an unavailable result. Check the merged
manifest and exercise the enabled features on the exact artifacts, including the
Wear bundle when applicable.

Review both the data inventory and any general Android permission statement in
the public policy. Record which variant and feature can access each data type,
what permission the app requests, and what the feature sends to the configured
Gateway or service after a grant. See
[Android distribution](/platforms/android#install-outside-google-play).

## HealthKit summaries

[HealthKit summaries](/platforms/ios-healthkit) require a device opt-in and explicit
Gateway authorization. When `health.summary` is invoked, the device computes
read-only aggregates for today's steps, sleep duration, average resting heart rate,
and workout count and duration. The response contains aggregates and time bounds.

The response goes to the configured Gateway. A direct CLI invocation returns it to
the CLI operator. An agent invocation can send it to the configured model provider
and leave it in conversation history. Trace both paths for the release candidate.
Confirm who receives the summary and how the user stops sharing and manages retained
data. For every third-party recipient, including a third-party-operated Gateway,
verify that the app discloses the transfer and obtains express permission before
sharing a summary. Test that withholding permission prevents the transfer.
Review the evidence
with the privacy and product owners using
[Apple's privacy review guidelines](https://developer.apple.com/app-store/review/guidelines/#privacy).

Have the privacy owner verify each third-party recipient's service and actual use
under [Apple's HealthKit sharing rules](https://developer.apple.com/documentation/healthkit/protecting-user-privacy).
For the health and fitness flows covered here, verify that any third-party recipient
provides a health or fitness service to the user. Verify that the candidate blocks transfers
outside the approved recipient and purpose.

## Official iOS push relay

[Official iOS builds use a hosted push relay](/platforms/ios#relay-backed-push-for-official-builds).
The relay handles the raw APNs token and sends the push. The paired Gateway stores
a relay handle and send grant on that path. Local builds can use direct APNs,
where the Gateway handles the raw token.

For the exact official build, ask the relay operator to confirm the service
owner, purpose, registration and routing fields, push payload, and what Apple
receives. Confirm which fields are logged, how long they are retained, and what
happens when the user disconnects or reinstalls. Record the relay flow separately
from user-run Gateway processing when reviewing the public policy.

## Reconcile each disclosure

1. Trace device, Gateway, relay, and provider flows using synthetic data for
   [the release candidate](https://github.com/openclaw/openclaw/blob/main/contributing/platforms/mobile-store-release-readiness.md). Record
   access, transfer, processing, consent, and retention separately.
2. Have the privacy owner review the factual discrepancies and the product owner
   resolve any consent or recipient decisions.
3. Have the website owner publish the approved policy copy. Verify the public
   URL, effective version, and links from the candidate app and store listings.
4. Have the release owner reconcile Apple App Privacy with the verified flows
   under Apple's definitions.
5. For Play, reconcile each package's global Data safety form with all covered
   versions still distributed, including older builds during a staged rollout.
   Use internal testing to gather evidence and verify the declaration requirements
   for closed, open, and production tracks. See
   [Google Play's Data safety guidance](https://support.google.com/googleplay/android-developer/answer/10787469?hl=en).
