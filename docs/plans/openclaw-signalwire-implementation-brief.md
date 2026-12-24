# OpenClaw SMS/MMS: SignalWire Compatibility API provider

**Proposed PR:** `feat(sms): add SignalWire Compatibility API provider support`  
**Audit date:** 2026-12-23  
**Target:** openclaw/openclaw, `extensions/sms`, upstream main observed on audit date.  
**Deliverable:** engineering specification, not an implemented patch.

## 1. Evidence and scope

Directly inspected upstream main via GitHub's source viewer and raw-file links: all 15 implementation modules listed in the change map below, plus package.json, openclaw.plugin.json, configured-state.ts, api.ts, channel-plugin-api.ts and secret-contract-api.ts. The source directory and test filenames were verified. Individual test contents were not comprehensively reviewed or executed. Direct Git fetch failed in this environment, so an immutable HEAD SHA could not be established. The SMS directory's latest displayed change was c2286fd3c9b096d74e1e7b8e39971aef37cd6ce5 (manifest metadata); this is not necessarily the checkout HEAD. Capture the actual base SHA and rerun discovery on the implementation checkout before editing.

Observed package metadata: @openclaw/sms version 2026.12.17; openclaw.compat.pluginApi >=2026.12.17; build.openclawVersion 2026.12.17; install.minHostVersion >=2026.9.8; bundledDist false. The current docs showed latest stable host v2026.12.18. Do not mistake minimum install host for runtime API compatibility. Target a matching supported host and plugin build; older 2026.12.2/2026.12.6 installations require an independently audited backport or upgrade.

Goal: bidirectional carrier SMS and MMS from a purchased SignalWire phone number to an OpenClaw agent, preserving existing channel id sms, user policies, pairing, durable ingestion, agent/session routing, chunked sends, automation defaults, hosted attachments, diagnostics and Twilio behavior. No FreeSWITCH or Signal Messenger dependencies.

PR scope: directly configured E.164 SignalWire number; SMS + MMS, both directions; signed inbound webhooks and delivery callbacks; provider-aware diagnostics and multi-account isolation. SignalWire MessagingServiceSid/number groups exist in the API but are deferred to a later PR; Twilio Messaging Service remains unchanged. Defer Relay/WebSocket, voice, RCS, WhatsApp, bulk messaging, automatic remote provisioning, carrier compliance automation. Do not change channel target semantics or default-to authority.

## 2. Source inventory and edit map

Paths relative to extensions/sms unless noted. Existing names are from source; new names below are proposals.

| File                                  | Existing functions/surfaces                                                                                                                                                                                                                                                                          | Required delta                                                                                                                                       |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| src/config-schema.ts                  | SmsAccountConfigSchema, SmsConfigSchema, SmsChannelConfigSchema                                                                                                                                                                                                                                      | Strict provider option, credentials, UI hints, cross-field validation after inheritance.                                                             |
| src/types.ts                          | ResolvedSmsAccount, SmsChannelConfig, SmsInboundMessage, SmsSendResult                                                                                                                                                                                                                               | Provider-aware resolved account; opaque message IDs; optional delivery kind. Config types inferred from schema.                                      |
| src/accounts.ts                       | hasBaseAccount, readSmsAccount, resolveSmsAccount, inspectSmsAccount, isSmsAccountConfigured                                                                                                                                                                                                         | Resolve provider before fallback; separate signing secret status; validate sender, space, project.                                                   |
| configured-state.ts                   | hasConfiguredSmsAccount, hasConfiguredSmsChannelState                                                                                                                                                                                                                                                | Make lazy configured-state logic match runtime resolution without resolving secrets.                                                                 |
| src/secret-contract.ts                | channelSecrets, hasTopLevelSmsAccount, hasEnvBackedDefaultSmsAccount, collectRuntimeConfigAssignments                                                                                                                                                                                                | Register signing key at channel and account level, conditional active assignment and inheritance; do not resolve unused provider secrets.            |
| secret-contract-api.ts                | public reexports                                                                                                                                                                                                                                                                                     | Keep entry point; update generated contract surfaces as needed.                                                                                      |
| src/credential-availability.ts        | assertSmsCredentialOwnerAvailable                                                                                                                                                                                                                                                                    | Current snapshot checks only accountSid and authToken; compare provider, Space, signing key and credential-bound route identity as appropriate.      |
| src/twilio.ts                         | requestTwilioApi, sendSmsViaTwilio, verifyTwilioSignature, resolveTwilioWebhookSignatureUrl, readTwilioWebhookForm, buildTwilioInboundMessage, resolveTwilioInboundSender, resolveTwilioMessageSid, respondTwiml, listTwilioIncomingPhoneNumbers, retrieveTwilioMessagingService, listTwilioMessages | Retain Twilio contract; extract only genuinely shared form, parsing and guarded HTTP primitives if beneficial. Introduce sibling adapter.            |
| NEW src/signalwire.ts                 | proposed sendSmsViaSignalWire, verifySignalWireSignature, listSignalWireMessages                                                                                                                                                                                                                     | Compatibility API endpoints, signature, status and message normalization.                                                                            |
| NEW src/provider.ts                   | proposed resolveSmsProvider                                                                                                                                                                                                                                                                          | Exhaustive internal adapter selection, no fallback on unknown provider, limits, callback URL and media policy.                                       |
| src/public-webhook-url.ts             | parseSmsPublicWebhookUrl, resolveTwilioStatusCallbackUrl                                                                                                                                                                                                                                             | Keep exact Twilio behavior; SignalWire callback URL must not gain Twilio fragment overrides.                                                         |
| src/send.ts                           | sendSmsTextChunks, sendSmsMessages, prepareSmsMediaAttempt, sendPreparedSmsMediaAttempt, createSmsSendResult, toSmsPlainText                                                                                                                                                                         | Select adapter, provider limits, receipt/error text and dispatch semantics.                                                                          |
| src/webhook.ts                        | createSmsWebhookHandler                                                                                                                                                                                                                                                                              | Select provider by trusted configured account, verify correct signature before classification, maintain bounded ingress and durable acknowledgement. |
| src/gateway.ts                        | collectSmsStartupWarnings, startSmsGatewayAccount                                                                                                                                                                                                                                                    | Provider-aware startup checks and routes; preserve graceful stop and duplicate route rejection.                                                      |
| src/ingress-spool.ts                  | parseSmsIngressForm, createSmsIngressSpool                                                                                                                                                                                                                                                           | Validate signed project and recipient; provider-aware IDs and spool identity. Prevent cross-provider stale or replayed payload dispatch.             |
| src/inbound.ts                        | dispatchSmsInboundEvent                                                                                                                                                                                                                                                                              | Preserve access control before media retrieval, reply routing and session binding; neutral/provider-specific diagnostics.                            |
| src/media.ts                          | prepareHostedSmsMedia, requireTwilioMediaUrl, materializeSmsInboundMedia, resolveSmsHostedMediaRoute, tryHandleHostedSmsMediaRequest                                                                                                                                                                 | Split outbound limits and inbound URL/auth policy; reuse hosted store and SSRF protection.                                                           |
| src/delivery-observations.ts          | isTwilioDeliveryStatusForm, createSmsDeliveryRecorder, recordInitialSmsDeliveryResult, listRecentSmsDeliveryRecords, reduceDeliveryStatus                                                                                                                                                            | Provider-specific classification, namespace/key isolation, normalized states and conflict handling.                                                  |
| src/status.ts                         | probeSmsAccount, compareTwilioWebhook, compareTwilioMessagingService, formatSmsProbeLines                                                                                                                                                                                                            | Provider-aware non-mutating probes; no Twilio error-code hints for SignalWire.                                                                       |
| src/channel.ts                        | smsPlugin, sendSmsText, prepareSmsAttachmentAttempt, sendPreparedSmsAttachment                                                                                                                                                                                                                       | Provider-aware setup/metadata/delete fields, warnings, capabilities, retain shared channel core.                                                     |
| package.json                          | setup.fields, configuredState.env, version/compat/build/install                                                                                                                                                                                                                                      | Align metadata with runtime, add provider flags, signing secret sensitive, optional SDK dependency only if needed.                                   |
| openclaw.plugin.json                  | id, display metadata, service links                                                                                                                                                                                                                                                                  | Neutral multi-provider name/links; follow repository convention for multi-service attribution. Keep id sms.                                          |
| README.md, ../../docs/channels/sms.md | setup and channel docs                                                                                                                                                                                                                                                                               | Provider-specific requirements, example, procedures, limits and troubleshooting; regenerate inventory/schema as required.                            |

No new core channel id. Keep api.ts and channel-plugin-api.ts exports stable. Search repo-wide for hardcoded SMS/Twilio metadata, env names, secret registry, generated config and plugin inventory, target prefixes and mocks; update canonical source then regenerate, rather than manually editing generated output.

## 3. Design: minimal provider boundary

Use an internal adapter keyed by resolved provider: twilio | signalwire. Adapter owns:

- provider id and display name; resolved transport origin;
- send(account, to, text, mediaUrls, onPlatformSendDispatch) -> SmsSendResult;
- verifyWebhook(account, exactPublicUrl, headers, original form/raw body);
- inbound/callback normalization, callback URL, limits and media URL/auth policy;
- a read-only remote probe (or explicit unsupported check).

Keep the existing Twilio adapter's externally observed behavior and internal exports used by tests. Do not implement a generic operator-supplied arbitrary API URL. Do not select a provider using a header, callback fields, or agent input. No fallback to another provider on errors. Retain common SMS orchestration in send.ts, gateway.ts, inbound.ts and channel.ts. Prefer shared guarded HTTP primitives over a second unbounded SDK transport; a narrowly scoped official SDK signature validator is acceptable if maintained and approved under dependency policy.

## 4. Configuration contract (proposed)

Use existing accountSid and authToken settings as provider-neutral aliases (SignalWire Project ID and Messaging-scoped API token); retain actual field names for minimal migration. Add provider, signalwireSpaceUrl and webhookSigningKey. Space URL is a hostname only, such as my-space.signalwire.com; internally construct HTTPS origin. Do not expose arbitrary domains or full paths. Require exact single tenant DNS label followed by .signalwire.com, no userinfo, port, path, query, fragment, whitespace, escapes, IP or trailing lookalike suffix. Canonicalize ASCII case. Require SignalWire Project ID in UUID form; validate API token/signing key as non-blank secret strings with existing SecretInput schema, not an invented regex. Reject non-E.164 configured sender. For SignalWire require fromNumber, prohibit messagingServiceSid in first PR, require valid HTTPS publicWebhookUrl without userinfo or fragment, require distinct webhookPath for each account, and prohibit dangerouslyDisableSignatureValidation. No implicit SignalWire selection from presence of a key or hostname.

```json5
{
  channels: {
    sms: {
      enabled: true,
      provider: "signalwire",
      signalwireSpaceUrl: "my-space.signalwire.com",
      accountSid: "11111111-2222-4333-8444-555555555555",
      authToken: { source: "env", provider: "default", id: "SIGNALWIRE_API_TOKEN" },
      webhookSigningKey: { source: "env", provider: "default", id: "SIGNALWIRE_SIGNING_KEY" },
      fromNumber: "+12505550123",
      webhookPath: "/webhooks/sms",
      publicWebhookUrl: "https://claw.example.com/webhooks/sms",
      dmPolicy: "allowlist",
      allowFrom: ["+12505550124"],
      textChunkLimit: 1500,
    },
  },
}
```

Not valid on unmodified current plugin. Use SecretRef rather than putting secrets into command flags, repository files, logs or agent context.

Optional env fallback for the existing DEFAULT_ACCOUNT_ID ("default") only: SIGNALWIRE_PROJECT_ID, SIGNALWIRE_API_TOKEN, SIGNALWIRE_SPACE_URL, SIGNALWIRE_SIGNING_KEY, SIGNALWIRE_PHONE_NUMBER. Existing generic `SMS_*` settings retained except signature bypass is rejected for SignalWire. Explicit provider config required. Existing `TWILIO_*` fallbacks and legacy configs unchanged. Inspect the actual default-account selection semantics: current code uses literal DEFAULT_ACCOUNT_ID for env fallback, not every selected named account. Do not silently change that. Explicit config wins. Mixed deployments should use explicit named accounts with distinct paths and no provider-specific top-level credentials. If a named account explicitly differs in provider from inherited top level, prohibit inheritance of provider-specific credentials/sender/service fields from that provider (including signing secret), and enforce consistent secret-assignment and configured-state semantics. Reject ambiguous or contradictory settings rather than accidentally sending using another account.

Keep schema optional for partial config/disabled accounts and enforce required fields on resolved enabled accounts. Ensure inspect-mode treats unresolved SecretRefs correctly, strict-mode fails closed, and configured-state, startup warnings, probe and onboarding agree. Secret key rotation or provider/Space/account replacement must invalidate stale in-flight operations; compare current runtime snapshot before outbound dispatch, authenticated ingress and each sensitive fetch. Do not expose either secret in status, errors or logs.

## 5. REST transport

Verified official API routes (documented resource paths, no .json suffix required for SignalWire):

- POST https://{space}.signalwire.com/api/laml/2010-04-01/Accounts/{projectId}/Messages
- GET same /Messages?To={E164}&PageSize=3 (read only; filter as appropriate)
- GET same /Messages/{messageSid} (optional manual reconciliation)
- GET same /Messages/{messageSid}/Media (authenticated media metadata, optional provenance strategy).

Basic auth with project ID:API token, Messaging scope; x-www-form-urlencoded POST. URLSearchParams fields: From, To, optional Body, repeated MediaUrl, StatusCallback. Require at least text or media; preserve Unicode and plus signs. Response 201 JSON with sid (UUID in examples), status, from, to and account_sid. Normalize into SmsSendResult. Validate non-empty bounded sid; never assume SM prefix. Reject mismatched account_sid if provided. Use 1600 text ceiling and keep existing 1500 default chunk target. Provider API permits up to eight attachment URLs; plugin public send surface currently handles one, so keep one for this PR.

Twilio transport still POSTs <https://api.twilio.com/2010-04-01/Accounts/{accountSid}/Messages.json> and may use MessagingServiceSid. No provider fallback.

Preserve current fetchWithSsrFGuard, exact trusted host, HTTPS, 30s timeout, 1 MiB success/8 KiB error body limits, response cancellation/release, redacted errors, aborts and credential-owner check before dispatch. Do not forward credentials across redirects; forbid REST redirects unless an authenticated safe same-origin policy is explicitly justified. Maintain onPlatformSendDispatch timing, PlatformMessageNotDispatchedError only for known pre-dispatch failure, partial-send receipts and media cleanup. No automatic repeat on ambiguous network timeout after dispatch (duplicate charges/texts). Parse failures after possible acceptance must not imply no send. Distinguish rate limits and authentication/provider failures without revealing body, phone, token or signed URLs.

## 6. Webhook security, ingress and XML

SignalWire signs with a project Signing Key separate from REST API token. Header per official Compatibility docs: X-SignalWire-Signature. Use documented RestClient.validateRequest(signingKey, signature, exactPublicUrl, parsedForm) from @signalwire/compatibility-api, or current official @signalwire/sdk validateRequest if dependency/compatibility review favors it. If implementing the algorithm locally, independently inspect upstream SDK and assert exact known-answer vectors against it; do not assume Twilio HMAC SHA1 is identical. This brief does not assert algorithm parity. Reject missing/invalid signature, duplicate ambiguous critical fields or malformed bodies; never accept X-Twilio-Signature as an alternative for SignalWire absent separately proven documented behavior. Use raw form semantics for verification (do not normalize phone numbers or mutate body before validation). The original public URL including query is critical; never construct it from untrusted Host/X-Forwarded-* headers. Configure no fragment for SignalWire. Distinct callback and inbound routing must use the exact corresponding configured URL.

Reuse current POST only, 32 KiB, 5s body deadline, preauth pending caps (16/client,64/route), invalid-auth quota, per-sender and account admission quota, callback quota, trusted proxy handling, bounded replay cache and durable admission. Verify credentials/signature before dispatch, callback record writes, pairing or media operations.

Inbound documented form fields: AccountSid (Project ID), MessageSid, From, To, Body, NumMedia, MediaUrl0..., MediaContentType0... . Parse URL-encoded forms preserving signature inputs; reject contradictory duplicate/synonym fields. Require project match, To equals configured E.164 number, sender permitted by existing policy; allow media-only messages. Preserve Twilio validation for non-SMS prefixed addresses and its own sender IDs; SignalWire first PR explicitly E.164 direct messages only.

Do not feed callback bodies to agent. SignalWire status callbacks can contain Body/From/To/NumMedia alongside MessageStatus. Identify callback by provider-specific status contract (and ideally separate explicit status route if needed; otherwise prove classification of real inbound form and callback on shared route). Outbound callback statuses must not become inbound turns. If receiving/received callbacks exist, ignore or explicitly classify as non-agent status observations. Validate actual captured callback content type and form format before shipping; do not add unsigned JSON fallback. For any unknown/malformed callback, fail closed.

Reuse current ingress spool; only acknowledge accepted inbound once durable admission succeeds, not when agent finishes. Acknowledge valid duplicates/mismatched recipient/project as existing safe behavior; never enqueue them. Reuse empty XML Response for cXML if validated against real service, and standard HTTP success for status callbacks. No inline message reply; use REST send once via agent path. Namespace replay and spool durable identity by provider+account+project as needed. Preserve existing Twilio state; stale records after provider migration must not be reinterpreted. Ensure restart replay, claim/retry, media cleanup and exactly-once semantic admission remain intact. Pairing/allowlist remains mandatory for private deployments, not equivalent to signature verification. SMS is not end-to-end encrypted; use only approved low-risk agent capabilities.

## 7. MMS security and limits

Observed existing media.ts: requireTwilioMediaUrl ties first API hostname and path to signed account/message; guarded downloads allow specific Twilio CDN mms.twiliocdn.com; Basic auth on the permitted first origin only; bounded retries and download timeouts. Twilio limits in plugin docs: single outgoing attachment, images up to 5,000,000 bytes, others 500,000; 10 inbound attachments / 5 MiB total. Do not alter these limits or CDN allowlist for Twilio.

SignalWire cXML documentation specifies inbound MediaUrlN is public but unguessable: **do not attach API credentials to these URLs.** Exact media URL hosts and redirect policy are not documented in the consulted page and must be captured in an authorized live MMS test. Derive a narrow provider-owned exact host allowlist from verified samples and vendor contract before enabling SignalWire MMS downloads. If appropriate, use authenticated List Message Media on the configured Space to establish attachment identity; verify media metadata and actual download contract first. Do not invent CDN patterns, accept an arbitrary signed URL as an unrestricted network fetch, or allow all *.amazonaws.com. Treat signed query tokens as secrets; redact. Require HTTPS, no userinfo/unsafe port, reject private/link-local/loopback/IP literal/DNS rebinding/network metadata targets, redirects each hop validated; no credentials on public/CDN hops. Validate signed account + message identity, optional media list association, and enforce sender access before any fetch. Use existing guarded fetch, bounded timeouts (60s total per media, 30s header/read-idle, 4 min batch as currently observed), aggregate byte budget, count ceiling, sniff actual MIME, guard malicious filenames, clean partial files, preserve runtime media access controls. On failure give a neutral unavailable notice without leaking URL. No fetch for unsupported or unauthorized attachments.

Outbound: preserve existing hosted tokenized HTTPS path and expiry (10 minutes documented), exact route/purpose, random bearer, local-file authorization, bounded read, cache cleanup (including before-dispatch failure). Carrier fetch must be unauthenticated apart from bearer URL. Verify SignalWire actual GET/HEAD behavior; reject other paths/tokens, ensure no unrelated local file access and omit query string from proxy logs.

SignalWire documents overall 1.2 MB local number / 750 KB toll-free and recommends 500 KB for compatibility. First PR conservative maximum 500,000 bytes total per message including UTF-8 caption, bounded by mediaMaxMb. This is a design choice, not the provider's hard maximum. Support one item and documented MIME intersection of existing path and SignalWire (at minimum JPEG, PNG, GIF). Expand other types only when tested; do not reuse Twilio-only MIME mapping or misleading limits. No silent transcoding or attachment drop on outbound. Reject oversize/unsupported MIME before API dispatch; preserve partial-delivery semantics.

## 8. Delivery callbacks and diagnostics

SignalWire status fields: MessageSid, AccountSid, MessageStatus; ErrorCode optionally; Body and numbers may be present but never store them in delivery observations. Documented statuses queued, sending, sent, delivered, undelivered, failed, receiving, received. SID is opaque; compare account + provider + SID. Reuse reducer, dedup fingerprints and monotonic/conflict policies; preserve Twilio history namespace twilio-delivery-observations-v1, add SignalWire-specific namespace (proposed signalwire-delivery-observations-v1), or explicit migration-compatible equivalent. Never mix provider records even with same local account id. Keep retention existing 30 days / 5,000 and no bodies/numbers; sanitize callback error metadata. Handle callbacks before initial API result; do not regress final state on stale queued callback; conflicts remain visible. MMS generally has no delivery receipt in SignalWire, so sent is acceptable provider completion for MMS, not proof recipient saw it and not a reason to resend. Persist message kind if needed for honest diagnostics. Callback delivery is best effort; no promise of a final callback. Optional read-only manual reconciliation via GET Message; do not add polling scheduler in this PR unless specifically approved.

SignalWire callback URL must be exact HTTPS public path without Twilio rp/rt/rc fragment. Twilio's current resolveTwilioStatusCallbackUrl appends Twilio retry override fragment; keep existing unchanged. Use a dedicated provider-aware resolver and tests.

Status probe: branch probeSmsAccount by provider; verified GET Messages query to check token and recent inbound/outbound history; use local delivery observations. For remote phone ownership/configured messaging URL use actual current SignalWire documented number/resource endpoint and permissions after checking; if response cannot verify equivalent settings, explicitly report "webhook configuration not remotely verified" and give manual Dashboard check. Never report healthy without evidence or request privileged token to enable unnecessary probe. Preserve deadlines, aborts and redaction. No Twilio 11200, A2P-specific errors or messaging-service diagnostics on SignalWire. Distinguish API auth, signed webhook ingress, and carrier delivery.

## 9. Test and fixture specification

Actual observed existing test paths under src/: accounts.test.ts, channel.test.ts, delivery-observations.test.ts, gateway.test.ts, inbound.test.ts, ingress-spool.test.ts, media-limits.test.ts, media.test.ts, phone.test.ts, send.test.ts, session-route.test.ts, status.test.ts, twilio.test.ts, webhook.boundary.test.ts, webhook.delivery-admission.test.ts, webhook.test.ts. Helpers: partial-send.test-support.ts, webhook.test-support.ts. Keep original tests; add provider parameterization only where semantics match. New proposed signalwire.test.ts, provider.test.ts, and fixtures/signalwire/{inbound-sms.form,inbound-mms.form,status.form,send-success.json,send-error.json,signature-vectors.json}. Synthetic example IDs and secrets only; live captures sanitized and stored without actual bearer URLs/phone numbers. Re-sign sanitized payloads using independent official validator/vector generator. Do not generate expected signature using the same implementation under test.

Fixture example (not actual captured payload):

- Project: 11111111-2222-4333-8444-555555555555
- MessageSid: aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
- URL: <https://claw.example.com/webhooks/sms>
- From +12505550124; To +12505550123; Body hello + café 😀; NumMedia 0
- callback uses same AccountSid, outbound MessageSid, MessageStatus sent and NumMedia/NumSegments, plus Body/From/To.
- success: {"sid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","account_sid":"11111111-2222-4333-8444-555555555555","status":"queued","from":"+12505550123","to":"+12505550124"}.
- MMS fixture: actual confirmed provider host/path shape, synthetic token; no fabricated allowlist.

Automated acceptance matrix (each test must assert side effects or lack thereof):

1. Legacy Twilio config, env, SecretRef, service sender, status callback fragment, receipt and targets unchanged; full old suite passes.
2. Provider explicit and unknown provider rejected; no accidental SignalWire selection from env; default vs named fallback tests; mixed account route and secret isolation; disabled/unresolved secrets inspect mode; provider swap and rotation rejected midflight.
3. SignalWire valid config and placeholder URL validation; reject wrong host, userinfo, IP, suffix spoof, non-HTTPS callback, invalid UUID, blank/unknown key, absent sender, service SID and bypass flag.
4. POST correct origin/path/Basic/form, Unicode/plus encoding, text-only, media-only, one attachment+caption, long chunk ordering, response UUID and status. No Twilio endpoint touched; read-only probe correct endpoint.
5. Non-2xx/invalid JSON/oversize body, timeout, rate-limit, pre/post-dispatch distinction and partial receipt; no implicit retry; hosted cleanup; status and logs do not leak credentials.
6. Valid independent signature vector + raw encoding exact URL/query; wrong key/token/header/URL/body, missing and duplicate signatures, duplicate critical fields, spoofed proxy; no enqueue/record/fetch on invalid authentication; cross-provider signature rejected.
7. Signed wrong project, recipient and unauthorized sender; no agent turn or downloads; pairing and allowlist flows; media-only accepted; same message delivered twice causes one agent turn; crash/restart durable ingress; separate accounts not cross-routed.
8. Authenticated callback with Body not treated as inbound; duplicate/out-of-order callback plus initial send race; unknown/receiving statuses; conflicts; SignalWire MMS sent; no cross-provider record collision; logs and persisted records omit body/numbers.
9. Inbound media authorized and verified host; public URL never Basic-authenticated; malicious schemes, redirects, private DNS, credential leakage, over-count, over-budget, wrong MIME and timeout denied; unavailable notice; cleanup and retry bounded. Regression: Twilio legitimate CDN works, credentials not forwarded.
10. Outbound hosted media token valid, expiry, wrong token, traversal, cleanup, authorized local-file reads, HTTPS and GET/HEAD fetch; SignalWire limit 500k including caption; no extra dispatch for invalid media.
11. Remote diagnostics honest (no Twilio cues for SignalWire); CLI help/provider metadata, generated schema and secret registry consistent; mixed accounts choose correct send agent/account; defaultTo preserved.

Live release acceptance (test project and own approved phone, charges may apply; do not run in CI):

- Test authenticated read-only REST call, then outbound SMS. Verify actual request/response and SID.
- Configure only Messaging cXML webhook POST (do not change voice/voicemail handler).
- Send SMS from allowed phone, verify one correct session/reply; reject unlisted phone. Test pairing in isolated account. Restart then re-send/replay test.
- Send small JPEG inbound, capture sanitized URL/redirect/MIME behavior and verify agent receives image; send outbound JPEG, observe actual fetch and handset receipt; test media-only. Confirm callbacks signed with correct signing key, format, URL and status; MMS sent accepted.
- Test Twilio account concurrently on separate path; no crossover. Validate status output, delivery observations, rotation and rollback. Record redacted evidence of each gate. Do not claim MMS production ready until real-media host contract verified; if unavailable, do not enable unverified media fetch and mark MMS gate incomplete.

## 10. Implementation order / PR gates

Slice 0: clone fork, pin HEAD, read repository AGENTS.md and contributor/testing rules (including extension-local rules); git ls-files extensions/sms; rg provider-specific assumptions repo-wide; run baseline tests; record version metadata. Check upstream already added provider support before starting.
Slice 1: account/config/secret/configured-state/metadata and provider selection; test defaults and mixed accounts.
Slice 2: transport and send dispatch; mock SignalWire API; no regression.
Slice 3: signed ingress/callback URL/durable spool/authorization plus tests; SMS E2E.
Slice 4: verified inbound MMS and outbound hosted media policy; media test and live gate.
Slice 5: callback storage and probe/observability, documentation/packaging, cross-provider integration, CI and release gate.

Suggested focused commands, based on existing repo history:

```bash
git rev-parse HEAD
git ls-files extensions/sms
rg -n 'Twilio|TWILIO|twilio|authToken|accountSid|sms:' extensions/sms
pnpm install --frozen-lockfile
pnpm exec tsgo -p extensions/sms/tsconfig.json --noEmit
node scripts/run-vitest.mjs extensions/sms/src --reporter=verbose
pnpm config:channels:check
pnpm plugins:inventory:check
git diff --check
```

Verify script names and filter syntax in pinned checkout and follow current AGENTS/CI commands. Regenerate canonical metadata as required, then run repo-required formatting/lint/type checks and integration tests. These commands were not executed during this audit. Do not loosen tests or version gates to get green. Submit PR with base SHA, exact test commands/results, redacted live evidence, explicit scope exclusions and migration note.

## 11. Deployment on a Linux VPS (after implementation)

1. Back up config/state; verify currently running host, plugin API and gateway health, `openclaw --version`, `openclaw plugins inspect sms`. For a linked development build, use a matching monorepo checkout and dependencies under its own test gateway/profile, not the production user's existing install. Official CLI supports `openclaw plugins install --link ./extensions/sms`; ensure the path/package is ready for host loader and only one sms plugin is active. Prefer a reviewed packed plugin artifact or future official version after PR merges. Never replace production plugin while running or bypass compatibility.
2. Set secrets securely in user service environment or secret store; no shell history or command line arguments with actual tokens. Obtain Project ID, Space hostname, Messaging-scoped API token, distinct Signing Key, SMS/MMS-capable sender. Verify carrier requirements for selected local/toll-free number and destination. Do not put secrets into remote proxy.
3. Add proposed config patch, dry-run against patched build:

```bash
openclaw config patch --file ./sms.patch.json5 --dry-run
openclaw config patch --file ./sms.patch.json5
```

4. Use existing HTTPS reverse proxy to route only exact configured SMS webhook path to gateway loopback (typically 127.0.0.1:18789). Preserve external host/path/query and method, limit bodies and omit token query logging. Do not expose entire gateway, admin RPC or UI. Ensure gateway trustedProxies is restricted to actual proxy. Configure publicly reachable GET/HEAD for hosted media and POST for signed webhook on same path as existing plugin; no proxy auth challenge on carrier route. TLS valid. Keep existing voice/voicemail webhook unchanged.
5. In SignalWire Dashboard connect messaging to Compatibility/cXML webhook/Resource using exact publicWebhookUrl and POST (not SWML/modern JSON callback); preserve voice assignment. Verify actual configuration with test message. Do not use real credentials in examples.
6. Start/restart after config validation, as authorized service user. For Cweth's systemd user gateway: `systemctl --user restart openclaw-gateway.service` and `systemctl --user status openclaw-gateway.service --no-pager`. If migration guard or update trial remains active, finish/resolve installation first rather than bypassing it.
7. Verify:

```bash
openclaw channels capabilities --channel sms
openclaw channels status --channel sms --probe --json
openclaw message send --channel sms --target sms:+12505550124 --message "SignalWire test"
openclaw message send --channel sms --target sms:+12505550124 --message "photo" --media ./test.jpg
# If dmPolicy pairing:
openclaw pairing list sms
openclaw pairing approve sms <CODE>
```

Use real permitted test number, select intended account using current CLI account-selection option for multi-account. Keep explicit --channel sms; bare sms: collides with iMessage target routing in existing docs; preserve legacy twilio-sms: alias semantics and defer new alias unless tested repo-wide. 8. Rollback: stop test service, restore prior plugin selection and matching config snapshot (new config keys rejected by old schema), verify gateway health and routes, restore previous messaging webhook in SignalWire if changed. Do not erase shared state or interfere with voice handlers. Record non-delivered outbound IDs and avoid resending ambiguous requests.

## 12. References and verification limitations

- Upstream SMS tree: <https://github.com/openclaw/openclaw/tree/main/extensions/sms>
- Source modules: <https://github.com/openclaw/openclaw/tree/main/extensions/sms/src>
- Package metadata: <https://github.com/openclaw/openclaw/blob/main/extensions/sms/package.json>
- SMS docs: <https://docs.openclaw.ai/channels/sms>
- Plugin install: <https://docs.openclaw.ai/cli/plugins/install>
- SignalWire compatibility overview: <https://signalwire.com/docs/compatibility-api>
- Compatibility send: <https://signalwire.com/docs/compatibility-api/rest/messages/create-message>
- Message list: <https://signalwire.com/docs/compatibility-api/rest/messages/list-messages>
- Message retrieve: <https://signalwire.com/docs/compatibility-api/rest/messages/retrieve-message>
- Message media list: <https://signalwire.com/docs/compatibility-api/rest/message-media/list-media>
- Webhook authentication: <https://signalwire.com/docs/compatibility-api/guides/webhook-security>
- SDK validation: <https://signalwire.com/docs/server-sdks/reference/typescript/core/security/validate-request>
- cXML inbound messaging: <https://signalwire.com/docs/compatibility-api/cxml/reference/messaging>
- Status callback: <https://signalwire.com/docs/compatibility-api/rest/messages/webhooks/sms-status-callback>
- Media limits and accepted MIME: <https://signalwire.com/docs/platform/messaging/mime-types>

Verified source and public API contracts; not verified against a live paid SignalWire number, no implementation/tests were run, not a full review of every test, no immutable checkout HEAD retrieved. Outstanding evidence gates: actual signed callback form/header URL canonicalization and cXML acknowledgement, exact inbound media hosts/redirect and association, remote phone ownership/webhook probe endpoint/permissions, package SDK choice and host loader compatibility. Conservative choices: phone number only, one attachment, 500 KB outbound, no signature bypass, no new channel id, no Relay, no automatic provisioning or polling. These can be expanded in later PRs with evidence.
