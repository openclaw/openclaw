---
summary: "Request, paid-work, recovery, default, and measurement proof contracts"
title: "Behavioral proof scenarios"
read_when:
  - You are changing provider requests, paid work, recovery, or defaults
  - You are making cache, billing, or performance claims
---

## Scenario contracts

Choose cases by the wrong result a caller could observe. Test equivalent inputs
at the narrowest boundary that can detect the error. Combine dimensions when
their interaction changes the outcome. For example, check spelling variants
at the resolver and exercise delivery when the account or thread affects the
destination.

Keep independent expected values. Check exact bytes, counts and ordering when
they protect storage, billing, delivery or protocol contracts.

- Capture final serialized requests and resolved routing after real assembly:
  instructions, tools/order, input prefix, parameters, cache identity, endpoint,
  and auth mode. Warm-prefix reuse shares one preparation owner; document
  permitted differences. Standalone summaries need an intentional contract.
- Keep a paid provider result or never request it. Preflight predictable failures
  before calling. Distinguish not sent, uncertain, completed, and persisted;
  reconcile uncertainty. Exactly-once claims need proof retries cannot duplicate
  effects. Inject relevant failures and assert physical requests/usage, including
  rejected results. Local processing errors must not silently buy another call;
  preserve valid results without bypassing redaction, cancellation, or authority.
- Prove recovery through its diagnostic consumer with a sanitized reason/outcome.
  Warn on unexpected degradation; expected recovery may use a documented
  structured outcome. Persist replay decisions, reconstruct, and exercise the
  next request. Cover relevant compaction, switching, and concurrent edits;
  transient errors must not become permanent bans.
- Exercise defaults through the code that decides eligibility. Choose routes,
  auth modes, capabilities and stored states that change the decision. Cover
  supported and unsupported cases, not copied tables or precomputed flags.
- Support cost/performance claims with comparable request counts, input/cached/
  output tokens, and latency; name model, route, and conditions. Live cache or
  billing claims need live evidence; label estimates. Unrelated edits do not
  require paid benchmarks.

Use synthetic content and keep credentials out of captures.

## SecretRef registry regression contract

When extending SecretRef registry coverage, preserve this authoring requirement:

- `src/secrets/exec-secret-ref-id-parity.test.ts` should derive one sampled target
  per SecretRef class from registry metadata (`listSecretTargetRegistryEntries()`),
  then assert traversal-segment exec ids are rejected.
- If you add a new `includeInPlan` SecretRef target family in
  `src/secrets/target-registry-data.ts`, update `classifyTargetClass` in that test.
  The guardrail must fail on unclassified target ids so new classes cannot be
  skipped silently.

The current parity test covers shared exec-id vectors but no longer contains the
registry sampler or `classifyTargetClass`; restore that coverage when extending
registry families rather than assuming the vector checks cover registry traversal.
