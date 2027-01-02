---
summary: What OpenClaw's machine-checked security models claim, and their limits.
title: Formal verification (security models)
read_when:
  - Reviewing formal security model guarantees or limits
  - Checking which security behaviors have a formal model
permalink: /security/formal-verification/
---

OpenClaw has formal security models (TLA+/TLC) for its highest-risk paths: authorization, session isolation, tool gating, and exposure through misconfiguration. Each model checks that a path enforces its intended policy under stated assumptions.

This is **not** a proof that OpenClaw is secure. The models do not verify the TypeScript implementation.

<Note>
The models repository, `vignesh07/openclaw-formal-models`, is not publicly reachable, so you cannot reproduce the results today. Ask in the OpenClaw maintainer channels for its current location.
</Note>

<a id="what-this-is" />
<a id="where-the-models-live" />
<a id="reproducing-results" />

## Caveats

- The code can drift from the models.
- Results are limited to the states that TLC explores.
- Some claims assume a correct deployment and correct configuration.

<a id="claims-and-targets" />
<a id="gateway-exposure-and-open-gateway-misconfiguration" />
<a id="node-exec-pipeline-highest-risk-capability" />
<a id="pairing-store-dm-gating" />
<a id="ingress-gating-mentions-and-control-command-bypass" />
<a id="routing-and-session-key-isolation" />
<a id="v1++-models-concurrency-retries-trace-correctness" />
<a id="pairing-store-concurrency-and-idempotency" />
<a id="pairing-store-concurrency-and-duplicate-prevention" />
<a id="ingress-trace-correlation-and-idempotency" />
<a id="ingress-trace-correlation-and-duplicate-prevention" />
<a id="routing-dmscope-precedence-and-identitylinks" />

## Claims

Many claims also have a negative model, which shows that the check fails when the protection is removed.

| Area                     | Claim                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway exposure         | Binding beyond loopback without auth can allow remote compromise. A token or password blocks unauthenticated attackers.                                                |
| Node exec                | `exec host=node` requires an allowlisted and declared command, plus live approval when configured. Approvals cannot be replayed.                                       |
| Pairing requests         | Requests respect their expiry and the pending-request cap. Overlapping or repeated requests cannot exceed the cap or create duplicates.                                |
| Mention gating           | In groups that require a mention, an unauthorized control command cannot bypass that requirement.                                                                      |
| Session isolation        | DMs from different people do not share a session unless you link or configure them to.                                                                                 |
| Incoming provider events | Provider retries are not processed twice. When one event becomes several messages, each keeps the same trace identity.                                                 |
| `dmScope`                | `main` shares one session across DMs. `per-peer`, `per-channel-peer`, and `per-account-channel-peer` keep DMs separate. Channel overrides win over the global setting. |
| `identityLinks`          | Sessions merge only inside an explicitly linked group.                                                                                                                 |

If several people message your agent, choose an isolating `dmScope`. See [Session management](/concepts/session).

## Related

- [Threat model](/security/THREAT-MODEL-ATLAS)
- [Contributing to the threat model](/security/CONTRIBUTING-THREAT-MODEL)
- [Incident response](/security/incident-response)
