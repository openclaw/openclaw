---
summary: "Collect signed build, runtime, and store evidence for mobile releases"
read_when:
  - Preparing an App Store or Google Play submission
  - Reviewing mobile privacy declarations and release artifacts
title: "Mobile store release readiness"
---

Use this checklist with the existing mobile release lanes. Record the source commit,
signed artifact hashes, app identifiers, versions, and storefronts for the candidate.
App Review submission and Play production promotion remain release-owner decisions.

## Identify the candidate

| Distribution                | Evidence to inspect                                                                                                                                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iOS App Store or TestFlight | Exported IPA, including the main app, share extension, Live Activity widget, and watch companion. Record which distribution path produced the build.                                                                                                  |
| Google Play                 | Signed phone `playRelease` and Wear release AABs. Inspect the two bundles independently, including on the internal track.                                                                                                                             |
| Android outside Play        | Signed `thirdPartyRelease` APK, when distributing one. Current Android store releases are independent of Gateway tags. See [Install outside Google Play](https://docs.openclaw.ai/platforms/android#install-outside-google-play) for historical APKs. |

Use the [iOS release runbook](https://github.com/openclaw/openclaw/blob/main/apps/ios/VERSIONING.md)
and [Android release runbook](https://github.com/openclaw/openclaw/blob/main/apps/android/VERSIONING.md)
for release identity, workflows, and recovery. Use the signed outputs retained by the
store release workflows when available. For a separate local archive validation, use
`pnpm ios:release:archive` or `pnpm android:release:archive` under the applicable runbook.
If a release lane fails, stop at the failing step and follow its recovery instructions.

## Inspect the signed artifacts

### iOS

- [ ] Run `scripts/ios-validate-app-store-ipa.sh` for the main app's identity,
      provisioning, entitlements, purpose strings, and push configuration. Inspect
      the signed extensions and watch app separately, including their app groups,
      provisioning, background modes, and purpose strings where applicable.
- [ ] Inventory the packaged `PrivacyInfo.xcprivacy` files and resolved SDK versions.
      Compare declared reasons with API use, including private and shared App Group
      defaults. Generate the Xcode privacy report and verify applicable binary SDK
      signatures. See [Apple's third-party SDK requirements](https://developer.apple.com/support/third-party-SDK-requirements/).
- [ ] Record the archive's Xcode and SDK versions. Check
      [Apple's current submission requirements](https://developer.apple.com/support/upcoming-requirements/)
      for the candidate.

### Android

- [ ] Inspect merged manifests for the Play phone and Wear bundles. Record package
      identity, target SDK, exported components, permissions, and foreground-service
      types. Check each form factor against
      [Play's target API requirements](https://support.google.com/googleplay/android-developer/answer/11926878).
- [ ] Verify that sideload-only permissions stay out of the Play bundles. Inspect
      the sideload APK's own merged manifest when preparing one.
- [ ] Inventory packaged native libraries and ABIs. If the build contains native
      libraries, verify ELF segment and APK packaging alignment and exercise the
      affected paths, such as voice, on a 16 KB environment. If it contains none,
      record that from the artifact inventory. See
      [Android's 16 KB guidance](https://developer.android.com/guide/practices/page-sizes).

## Verify runtime behavior

Use synthetic data and reviewer-equivalent devices and accounts. Record redacted
evidence for each applicable step.

- [ ] Trace prompts, attachments, audio, device identity, contacts, calendar,
      location, and optional HealthKit summaries through their actual recipients.
      Cover default and opt-in configurations, the phone, and any companion app.
      For Wear, include the connection through the paired Android phone.
- [ ] Exercise permission grants, denial, and revocation. Repeat the affected
      flows after switching Gateway or provider. For HealthKit, verify the app
      switch, the Gateway command allowlist, and the returned fields. HealthKit
      can return no readable values without revealing whether access was denied.
- [ ] For other iOS flows that send personal data to third-party AI, verify
      that the app identifies the recipient and obtains explicit permission before
      transfer. Test that withholding permission blocks the transfer. See
      [Apple's privacy review guidelines](https://developer.apple.com/app-store/review/guidelines/#privacy).
- [ ] Where Play's AI-content reporting rules apply, submit a synthetic report
      entirely within the app and verify that the developer receives it. Check
      content controls for the backend under review. Assess moderation and
      blocking separately if the candidate supports shared or public user content. See
      [Play's AI-generated content guidance](https://support.google.com/googleplay/android-developer/answer/13985936?hl=en).
- [ ] Trace Canvas, web views, native actions, plugins, deep links, and provider
      sign-in. Record which actions run on the Gateway and which run in the app.
      Flag third-party software or purchases for storefront review where applicable.
- [ ] Identify where app accounts can be created and who controls each account.
      Where deletion requirements apply, verify the required routes and record
      retained data.
- [ ] Exercise local-network and cleartext exceptions, redirects, and public
      endpoints used by the candidate.

## Hand off console and disclosure evidence

- [ ] Provide a synthetic reviewer setup for each shipped form factor, including
      Gateway access, regional availability, optional permissions, and a repeatable
      core workflow. Verify that the reviewer can reach every feature under review,
      including gated features. Provide working test credentials or a demo setup,
      along with the necessary instructions and resources. See
      [Apple App Review](https://developer.apple.com/app-store/review/guidelines/#before-you-submit)
      and [Play reviewer access](https://support.google.com/googleplay/android-developer/answer/15748846).
- [ ] Reconcile the public policy and in-app links, Apple App Privacy, and Play
      Data safety against the observed data flows. See
      [Mobile privacy disclosure review](https://docs.openclaw.ai/platforms/mobile-privacy-disclosures).
- [ ] Verify applicable foreground-service declarations, use-case videos,
      age and content ratings, location-sharing descriptors, developer or trader
      verification, and storefront-specific requirements in the relevant console.

Release, privacy, and product owners record the disposition of any unresolved item
for the exact candidate and storefront. Preserve the deciding owner and evidence
with each exception.
