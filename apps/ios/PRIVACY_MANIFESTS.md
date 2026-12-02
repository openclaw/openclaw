# Required-reason API declarations

These manifests describe first-party API access, not App Store privacy labels or
an assertion that no data is collected. Collection and tracking declarations need
a separate data-flow review. Third-party SDK manifests remain owned by the SDKs.

Apple's [required-reason API list](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype)
is the authority for the reason codes below.

| Resource owner | Category / reasons | Source use |
| --- | --- | --- |
| iOS app | UserDefaults / CA92.1 | App-local preferences in Settings and Gateway settings |
| iOS app | FileTimestamp / C617.1 | App-container gateway log metadata in `GatewaySettingsStore` |
| Share extension | None directly | Shared access is in OpenClawKit and OpenClawNativeState |
| Activity widget | None | ActivityKit content and bundled fonts; no required-reason APIs found |
| Watch app | UserDefaults / CA92.1 | WatchInboxStore and WatchDirectNode preferences |
| OpenClawKit | UserDefaults / CA92.1, 1C8F.1 | TalkChimePlayer, InstanceIdentity, and App Group ShareGatewayRelaySettings |
| OpenClawKit | FileTimestamp / C617.1 | DeviceIdentitySQLiteStore checks app-container file metadata |
| OpenClawKit | SystemBootTime / 35F9.1 | RealtimeTalkOutput timing and OpenClawIDNodeTunnel deadlines |
| OpenClawNativeState | FileTimestamp / C617.1 | Local database identity, receipt and credential file metadata |
| OpenClawChatUI | UserDefaults / CA92.1 | Local chat/sidebar/model preferences |
| OpenClawChatUI | SystemBootTime / 35F9.1 | Mermaid elapsed-time measurements |

XcodeGen explicitly copies the app/extension manifests to their bundle roots.
SwiftPM copies each library's manifest into its resource bundle. OpenClawKit's
existing `Resources` processing includes its manifest. Empty API arrays on the
share and widget targets do not declare the absence of data collection.

## Unresolved shipping blockers

This baseline is not complete App Store compliance. Do not add a reason merely
to silence validation when the behavior does not meet its conditions:

- `DeviceStatusService` and `WatchDirectNode.deviceStatus` send raw system uptime
  and disk capacity to a paired Gateway. Boot-time reason 35F9.1 permits elapsed
  intervals, not raw uptime. Disk-space reason 85F4.1 permits off-device display
  only over the local network, to the same user's device, with explicit permission;
  Gateway routing is not limited to that case. The optional bug-report reasons
  also require a user-visible report and affirmative submission. No such reason
  is asserted here. The owner must choose a behavior change or obtain an approved
  reason from Apple before shipping these paths.
- The iOS `RealtimeTalkRelaySession` timestamps microphone frames with raw system
  uptime; OpenClawKit's audio sender forwards that timestamp to the Gateway.
  Declaring 35F9.1 for internal timing does not authorize that separate export.
  The owner must resolve the timestamp contract before claiming compliance.
- This source audit does not certify transitive SDK binaries (including WebRTC,
  Sodium, ESPProvision, GRDB, and the watch Rust static library).

On macOS, regenerate with XcodeGen, build and export a signed archive, and inspect
the actual iOS/watch/extension and SwiftPM resource bundles. Run the existing
`scripts/ios-validate-app-store-ipa.sh --ipa <exported.ipa>` gate. Review Xcode's
aggregated privacy report and App Store Connect diagnostics. Source/plist tests
on Linux do not prove archive packaging, signatures, or App Store acceptance.
