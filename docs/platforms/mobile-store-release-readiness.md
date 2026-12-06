---
summary: "Evidence required before submitting the iOS, Android phone, and Wear apps to public stores"
read_when:
  - Preparing an App Store or Google Play submission
  - Reviewing mobile privacy declarations and release artifacts
title: "Mobile store release readiness"
---

# Mobile store release readiness

Use this checklist with the existing mobile release lanes. It does not authorize
an upload, App Review submission, or Play production promotion. Source inspection
is not release certification: attach evidence for the exact source commit,
signed artifact hashes, app identifiers, versions, and storefronts under review.

This checklist follows a source audit of commit
`7e5f32fdd389ac534a82626e18c68e57b79969fe`. Recheck findings on the candidate;
an unchecked item means unknown, not a confirmed policy violation.

## Distribution boundaries

- **iOS:** inspect the main app, share extension, Live Activity widget, and watch
  companion in the exported IPA. TestFlight and public App Review have different
  distribution steps; an internal test is not public-store approval.
- **Google Play:** inspect the phone `playRelease` and Wear release AABs
  independently. Internal-only distribution does not establish production readiness.
- **Android sideload:** inspect `thirdPartyRelease` separately. Its SMS, call-log,
  media, and background-location capabilities must not be attributed to Play.
- **macOS:** notarized direct distribution is not Mac App Store qualification.

Use [iOS setup](/platforms/ios) and [Android setup](/platforms/android) for
runtime behavior. The repository's `apps/ios/VERSIONING.md` and
`apps/android/VERSIONING.md` own release identity and recovery.

## Artifact evidence

### Apple privacy and signing

- [ ] Inspect every shipped executable and resource bundle for applicable
      `PrivacyInfo.xcprivacy` declarations. Match required-reason categories to
      concrete first-party API usage; app-owned defaults and App Group defaults
      have different reasons.
- [ ] Generate the Xcode privacy report. Inventory resolved SDK versions,
      packaged manifests, and applicable binary SDK signatures against
      [Apple's SDK requirements](https://developer.apple.com/support/third-party-SDK-requirements/).
      One app manifest does not certify dependencies.
- [ ] Compare signed entitlements, provisioning profiles, app groups, purpose
      strings, and background modes across app, extensions, and watch.
      Exercise grant, denial, and revocation on the actual build.
- [ ] Record the archive's Xcode and SDK versions, not only project settings.
      Verify [current submission requirements](https://developer.apple.com/news/upcoming-requirements/)
      at submission time.

Reuse `scripts/ios-validate-app-store-ipa.sh` for the checks it implements.
A successful signing check alone does not prove privacy, SDK, or runtime compliance.

### Android variants and native libraries

- [ ] Dump merged manifests from both signed Play bundles, including dependency
      additions. Check package identity, target SDK, permissions, exported
      components, and foreground-service types for each form factor.
- [ ] Confirm SMS/call-log and other sideload-only permissions have not leaked
      into Play. Keep the sideload artifact's own disclosure accurate.
- [ ] Inventory every packaged native library and ABI. Verify ELF load-segment
      and APK packaging alignment using the
      [Android 16 KB guidance](https://developer.android.com/guide/practices/page-sizes).
      Exercise voice and other native-library paths on a 16 KB environment.
      No native libraries is a recorded result, not an assumed pass.
- [ ] Check phone and Wear separately against the
      [current target API requirements](https://support.google.com/googleplay/android-developer/answer/11926878).

Use the existing `pnpm android:release:archive` and
`pnpm ios:release:archive` lanes for authorized local archive validation.
Do not use an archive command or lower-level uploader to bypass a failed release lane.

## Runtime and disclosure evidence

Use synthetic data and reviewer-equivalent devices/accounts. Keep personal
credentials, raw health data, APNs tokens, and private transcripts out of public PRs.

- [ ] Trace prompts, attachments, audio, device identity, contacts, calendar,
      location, and optional health aggregates from device to Gateway and any
      provider. Include phone and Wear, default and opt-in configurations.
- [ ] Match the public policy, Apple App Privacy labels, and Play Data safety
      answers to those flows. These are three separate deliverables, not outputs
      inferred from a permission list.
- [ ] Reconcile HealthKit and hosted push-relay disclosures. Confirm recipient,
      purpose, consent, retention, and deletion before claiming those boundaries
      are enforced. See [privacy disclosure review](/platforms/mobile-privacy-disclosures).
- [ ] Test denial and revocation and changes of Gateway/provider. Confirm that
      the shipped consent applies to the actual recipients and data.
- [ ] Demonstrate in-app AI-content reporting, developer handling and a receipt;
      a bug-report link or an email draft is not evidence of delivery.
      Validate supported-backend content controls. Assess shared/public sessions
      separately for UGC moderation and blocking requirements.
- [ ] Trace native actions, Canvas/WebView, plugins, deep links, and provider
      sign-in. Distinguish Gateway-side execution from code running in the mobile
      app. Review any third-party software and agent-facilitated purchase flows
      against the applicable store rules.
- [ ] Inventory account creation by controller. Pairing, sign-out, and cache
      clearing are not account deletion. Where app-account creation exists,
      test required in-app and web deletion and document retained data.
- [ ] Exercise cleartext/local-network exceptions, redirects, and public
      endpoints. Do not claim universal encryption from TLS support alone.

## Store-console and reviewer handoff

Release, privacy, and product owners must resolve these outside a source PR:

- [ ] A working synthetic reviewer setup for iPhone, Android phone, and Wear,
      including required Gateway access, regional availability, optional
      permissions, and a repeatable core workflow without staff intervention.
- [ ] App Privacy / Data safety answers and foreground-service declarations,
      with any required use-case videos.
- [ ] Applicable age/content ratings, location-sharing descriptors,
      developer/trader verification, and storefront-specific requirements.
      Recheck live console notices; do not encode policy deadlines permanently
      into source-only pass/fail tests.
- [ ] Public policy publication and working in-app/store links.
- [ ] Explicit disposition of unresolved HealthKit recipients, AI reporting,
      shared-content moderation, account deletion, remote software and purchases.

Record each exception with the deciding owner, candidate identity, affected
storefront and evidence. An unknown release gate remains unresolved; a draft PR,
clean static scan, or passing unit test cannot clear it.
