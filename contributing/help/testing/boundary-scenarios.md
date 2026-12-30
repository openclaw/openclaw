---
summary: "Request, paid-work, recovery, default, and measurement proof contracts"
title: "Behavioral proof scenarios"
read_when:
  - You are changing provider requests, paid work, recovery, or defaults
  - You are making cache, billing, or performance claims
---

## Scenario contracts

Select cases by the wrong outcome a caller could observe. Combine dimensions
only when their interaction changes that outcome. For example:

- Test equivalent prefixes at the resolver. Exercise delivery for account or
  thread differences that change the destination.
- Keep an actual restart for a persistence failure. Queue order in memory
  cannot prove recovery after the process exits.

Use independent expectations and synthetic data. Keep credentials out of captures.
Check exact bytes, counts and ordering for storage, billing, delivery and protocol contracts.

- Requests: inspect the serialized request after real assembly, including instructions,
  tool order, prefix, parameters, cache identity, routing, endpoint and auth.
  Share warm-prefix preparation. Document allowed differences and justify separate summaries.
- Paid work: preflight predictable failures. Keep a paid result or avoid the call.
  Distinguish unsent, uncertain, completed and persisted work. Reconcile uncertainty.
  Inject relevant failures, including rejection. Verify physical requests and usage.
  Prove retries don’t duplicate effects. Local errors must not silently buy another
  call or bypass redaction, cancellation or authority.
- Recovery: check the diagnostic consumer’s sanitized reason and outcome. Warn on
  unexpected degradation. Document expected recovery. Persist replay decisions,
  reconstruct and exercise the next request. Cover relevant compaction, switching
  and concurrent edits. Transient errors must not become permanent bans.
- Defaults: exercise supported and unsupported decisions through the eligibility
  owner. Vary routes, auth, capabilities and stored states that affect the decision.
- Performance: compare requests, input/cached/output tokens and latency under
  matched model, route and conditions. Label estimates. Live cache or billing
  claims need live evidence. Unrelated edits don’t require paid benchmarks.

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
