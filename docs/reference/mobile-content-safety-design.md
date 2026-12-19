---
summary: "Design decisions and acceptance criteria for mobile AI safety, reporting, and account lifecycle"
read_when:
  - Reviewing mobile app-store content safety and reporting requirements
  - Planning mobile execution, purchase, or account-lifecycle changes
title: "Mobile content safety design"
---

# Mobile content safety design

**Design only; no remediation is implemented by this document.** This is a
reviewable decision set, not a claim of App Store or Google Play compliance.
It does not introduce an endpoint, change execution permissions, disable tools,
add purchases, or authorize account deletion. Store submission requires a later
implementation and evidence for the selected product scope.

## Existing owners and limits

This inventory uses source baseline
`f9219a19cc17153b8d302b50a5452dec8277dc3a`. Paths are repository-relative.

| Surface                    | Existing owner and evidence                                                                                                                                                                                                                                                                                                                       | Limit relevant to this design                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iOS and shared native chat | `apps/shared/OpenClawKit/Sources/OpenClawChatUI/ChatMessageViews.swift` renders message bodies and action menus; `apps/shared/OpenClawKit/Sources/OpenClawChatUI/ChatMessageVisibleText.swift` extracts visible text without tool traces.                                                                                                         | A message menu is an integration point, not an implemented abuse-reporting workflow. Visible text alone may omit the harmful attachment or tool output. |
| Android chat               | `apps/android/app/src/main/java/ai/openclaw/app/ui/chat/ChatMessageViews.kt` renders chat content.                                                                                                                                                                                                                                                | Native Android and native iOS need equivalent reporting and outcome states; a web-only link does not prove native coverage.                             |
| Bug and feature feedback   | `ui/src/lib/issue-links.ts` fixes public GitHub issue-template URLs. `ui/src/components/report-issue-link.tsx` opens the bug form without runtime context; `ui/src/e2e/feedback-links.e2e.test.ts` covers that boundary. Android About links in `apps/android/app/src/main/java/ai/openclaw/app/ui/SettingsScreens.kt` include community support. | These are support routes, not private abuse intake or proof that a content report reached the developer.                                                |
| Update-failure reports     | `src/infra/update-failure-report.ts` uses reviewed report preparation and a shared GitHub issue transport; ambiguous submission has a distinct outcome.                                                                                                                                                                                           | Reuse the preview/outcome pattern where appropriate, not the public destination or update-specific payload for sensitive abuse evidence.                |
| Execution approvals        | `apps/ios/Sources/Gateway/ExecApprovalPromptDialog.swift` renders command, host/node, allowed decisions, expiry and outcomes. Android `apps/android/app/src/main/java/ai/openclaw/app/GatewayExecApprovals.kt` models allowed decisions and terminal states.                                                                                      | An execution approval is not content moderation, purchase consent, or a guarantee that every agent action prompts.                                      |
| iOS account display        | `apps/ios/Sources/Settings/SettingsHubScreen.swift` reads the self profile. Shared `apps/shared/OpenClawKit/Sources/OpenClawChatUI/ChatTranscriptCache+SettingsAccount.swift` caches display fields by Gateway/credential binding.                                                                                                                | A displayed account or clearing its cached card is not account deletion.                                                                                |
| OpenClaw ID                | `ui/src/lib/openclaw-id/account.ts` retires the local account and attempts issuer sign-out; `ui/src/components/openclaw-id/account-menu.tsx` exposes sign-out.                                                                                                                                                                                    | Sign-out is distinct from deleting an issuer account, Gateway profile, or third-party provider account.                                                 |
| Apple transaction proof    | `apps/ios/Sources/Push/PushRelayClient.swift` uses StoreKit `AppTransaction` verification for relay registration.                                                                                                                                                                                                                                 | This is distribution proof, not evidence of an in-app product catalog or purchase flow.                                                                 |

No private, developer-operated content-report endpoint is established by these
inspected surfaces. Search findings are not proof that no other integration
exists: the implementation owner must check service inventories before choosing
or building intake. Do not label public GitHub feedback as abuse moderation.

## Decision 1: content policy and developer-owned reporting

The product owner must approve the supported audience, prohibited-content rules,
and applicable Apple/Google requirements for AI-generated content. Distinguish
AI output from content supplied or shared by users, including attachments,
imported channels, and shared conversations. Select the supported UGC surfaces
and audience explicitly; a private conversation does not prove all sharing
features are outside UGC requirements.

**Minimum routing decision before shipping:** name a developer-operated private
intake destination and an accountable review team. Decide whether an existing
private service can accept the required reports or whether a separately reviewed
service is needed. A Gateway-local report alone is insufficient when the Gateway
operator may be the reported party or cannot forward to the developer. A provider's
own feedback mechanism is not a substitute for developer receipt. No new URL or
RPC in this document is a working endpoint.

The approved route must specify:

- A report entry on the relevant AI response and shared/user content, plus an
  accessible fallback when the content cannot be opened. Keep **Report content**
  separate from **Report a bug** and security-vulnerability reporting.
- Categories, optional explanation, and a preview of the exact evidence leaving
  the device. Default to the selected content and minimum identifying context,
  not the full chat, Health history, prompt, tools, credentials, or hidden traces.
  Attachments require explicit selection and appropriate safe handling; never
  auto-download unsafe content to populate a report.
- A private developer-owned receipt identifier and recorded acceptance state.
  “Sent” requires intake acknowledgement, not opening a browser or storing a
  local draft. Show pending, failed, and unknown-delivery outcomes; retries must
  reconcile an earlier receipt rather than silently duplicate sensitive evidence.
- Who can access reports, purpose, retention period, deletion process, secure
  transfer/storage, and any lawful preservation exceptions. These remain owner
  decisions, not assurances supplied by client code. Keep evidence out of public
  issue URLs, logs, telemetry, and model requests by default. Disclose any onward
  transfer to a provider and its purpose before submission.
- Review, urgent escalation, action, appeal/contact, and reporter follow-up
  responsibilities. Set a realistic response policy before promising a deadline.
  Receipt proves delivery, not resolution or removal everywhere.

Filtering and response safeguards need their own approved scope: define what is
blocked before generation/display, what happens for unsafe output and provider
failure, and how false positives are reviewed. Provider safety settings alone
need verified coverage for each supported provider and media type. If UGC is
supported, define terms acceptance before contribution, report/remove controls,
user blocking where applicable, and developer contact. Blocking a user, hiding a
message, revoking sharing, and deleting source content are separate operations
owned by the relevant service; do not promise global removal from a local hide.
Age rating, child-safety handling, and any age restrictions require explicit
product/legal decisions rather than an invented client-only age gate.

### Implementation sequence and proof

1. Approve the policy, supported surfaces, intake owner and handling contract.
   Verify service availability, authentication appropriate to reporters, and
   routing for a disconnected or untrusted Gateway before designing payloads.
2. Add native iOS/shared chat and Android entry points and preview using their
   existing rendering owners. Reuse the bug-report flow's no-implicit-data rule,
   but retain the separate bug-report purpose and destination.
3. Exercise synthetic harmful text, attachment, imported message, and AI response
   cases through actual developer intake. Record a private receipt and verify the
   reviewer can act on the selected content without receiving unrelated context.
4. Prove cancel sends nothing; offline/error/timeout does not show false success;
   retry reconciles delivery; unsafe attachments and unknown content types follow
   the agreed evidence policy. Verify no sensitive data in URLs, logs, or public
   feedback. Use synthetic evidence only in PRs and screenshots.
5. Test the selected filtering, blocking, removal, and escalation outcomes on
   both mobile platforms and any embedded Dashboard route. A button screenshot
   or a mocked transport alone is not proof of moderation operations.

## Decision 2: execution and purchases

Keep the existing Gateway admission and execution owners. A mobile confirmation
must reflect the actual destination and allowed choices; it must not introduce a
second authorization decision after a request has been admitted. Explain which
operations can execute remotely and which persistent approval applies. Test
allowed, denied, expired, already-resolved, and disconnected outcomes in both
mobile approval surfaces without treating a displayed prompt as execution proof.

The product/release owner must inventory store-distributed capabilities against
current platform rules for downloaded or executed code, remotely supplied tools,
and digital goods. Decide whether any capability requires a product change or
store explanation. This design does not infer that remote execution is prohibited,
or authorize blanket tool removal to avoid review.

Inventory separately: acquiring the app, buying digital functionality in the app,
using existing third-party model accounts, and agent actions that may spend money
outside the app. Confirm whether any actual digital-goods sale or purchase link
exists across native, embedded web, and plugin surfaces; StoreKit relay proof
alone does not establish one. If purchases are introduced or an existing sale is
found, the responsible owner must select the applicable store-billing/exception
path by storefront and product, restoration/refund handling, and disclosures.
No billing integration is proposed as already present or approved here.

Acceptance evidence must show actual reachable flows, not only a dependency
search: inventory product/payment links, exercise cancel/failure and any restore
path, and distinguish permission to run a command from explicit authorization to
spend. Account connection and AI consent must not silently enable purchases.

## Decision 3: account lifecycle

Name the service owner for each account type before adding **Delete account**:

- OpenClaw ID issuer account and its data.
- Gateway-local profile, access, sessions, and shared records.
- Local device credentials, transcript/profile caches, and push registration.
- External provider/channel accounts, which have independent owners.

Determine where account creation is supported in the distributed app, including
web views. Where store rules require in-app deletion initiation, define the
reachable entry point and the owning service operation, reauthentication,
completion/failure evidence, retention exceptions, and support fallback. A link
must lead to the correct service's deletion process, not just a generic homepage.
Do not invent a deletion endpoint or represent an issuer logout as deletion.

The later implementation must preview the exact scope and consequences, including
what remains with other operators or providers. Verify cancellation, partial
service failure, successful deletion receipt, loss of access, and local cleanup
against that contract. Preserve other people's shared data according to the
approved ownership policy; do not cascade deletions across independent accounts.
A local-only disconnect should be labeled as such and must not claim to erase
Gateway history, provider records, or hosted push records.

## Review and release boundary

Product, privacy/legal, mobile maintainers, Gateway maintainers, and the named
intake/identity/payment service owners must record the selected decisions and
acceptance evidence before implementation is called complete. Consult the current
[Apple App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/)
and [Google Play policy center](https://play.google.com/about/developer-content-policy/)
for the actual distribution, audience, and storefront; this design is not legal
advice or a substitute for those reviews.

No behavior is changed here. There is no safe implementation-only substitute for
the unresolved intake ownership, evidence privacy, content-policy, purchase-scope,
and account-deletion decisions. Existing support links remain available, but are
not counted as completed content-safety remediation.
