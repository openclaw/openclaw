# MCP SecretRef integration — decision record

Status: all four first-implementation design decisions agreed by Chris Eckert (@ceckert). Maintainer/security review remains pending. No implementation, publication, or invitations are authorized or implied by this record.

Origin: https://team.openclaw.ai/chat/roboclaw/~key/dashboard/a429c92c-dbb9-464b-91e3-a151a15f024d
Source baseline: openclaw/openclaw at 1af1d1dda2037f02f92c17d66167170ab5ea50d7.
Review draft v1 is recorded in the originating conversation.

Recording rule: distinguish the user's explicit answer from the assistant's recommendation. Capture rationale, conditions, and unresolved questions. Prior agreement to develop the design is not approval of these four individual decisions.

## 1. Whole-field SecretRefs; no new templating
- Status: AGREED by Chris Eckert (@ceckert) for the first implementation.
- Decision: Option A. A SecretRef resolves to the complete header or environment value. For Authorization, the source supplies the full Bearer-prefixed value. Do not add concatenation, prefix, or template syntax; preserve existing authored-scalar behavior and never recursively interpolate provider output.
- User answer: "OK, Option A for the first implementation, with no new templating. It is the smallest extension of the existing SecretRef contract."
- Rationale: the smallest extension of the existing SecretRef contract.
- Conditions: this decision covers the first implementation. Future prefix/composition support is neither approved nor permanently ruled out; no such follow-up is currently authorized.

## 2. Existing immediate, per-server retirement instead of seamless draining
- Status: AGREED by Chris Eckert (@ceckert) for the first implementation.
- Decision: Option A. Following successful activation of changed credentials, use existing immediate, scoped connection/process retirement; preserve unaffected servers and connections, and never automatically replay tool calls. Reconnect or respawn on the next supported acquisition.
- User answer: "yes, Option A, accepting possible interruption of affected in-flight calls,"
- Conditions: possible interruption of affected in-flight calls is explicitly accepted. Their external outcome may be unknown, so automatic replay is prohibited. Seamless draining is not a first-implementation requirement. This decision does not settle failed-refresh behavior (decision 4).
- Rationale: chosen over introducing a new graceful-draining lifecycle; the user explicitly accepted the interruption tradeoff.

## 3. No plaintext fallback for CLI compatibility
- Status: AGREED by Chris Eckert (@ceckert) for the first implementation.
- Decision: Option A. Upstream credentials remain Gateway-owned; use supported bridges only with demonstrated feature and authority parity. Do not export resolved upstream credentials or process-local sentinels into CLI files or arguments. No plaintext compatibility fallback.
- User answer: "ok. Option A: no plaintext fallback for CLI compatibility."
- Conditions: existing scoped bridge credentials retain their existing delivery, scope, lifetime, and redaction contract. Unsupported SecretRef-backed CLI paths report explicit unavailability; safe refusal is not complete support. Existing scalar configurations retain their behavior. This does not prohibit final-spawn environment delivery to the explicitly configured stdio MCP server.
- Rationale discussed: preserve credential custody rather than turn a SecretRef back into an exported upstream secret. The user selected Option A without adding further conditions.

## 4. Preserve existing failed-refresh semantics; do not imply hard revocation
- Status: AGREED by Chris Eckert (@ceckert) for the first implementation.
- Decision: Option A. Reuse current cold/stale/strict and forced-cold behavior. Distinguish store save from runtime application; a broader refresh failure can preserve or restore prior active state. Clearly report saved-but-not-applied and possible continued use by the previous runtime. A successful save or deletion is not proof of successful runtime revocation.
- User answer: "yes, Option A for the first implementation,"
- Conditions: existing forced-cold handling still applies; this is not blanket permission to retain changed credentials as stale. Guaranteed local invalidation despite failed activation is not a first-implementation requirement. Any future stronger guarantee belongs in the shared secrets framework, not an MCP-only mechanism. Local invalidation does not revoke credentials at their issuer or undo requests already sent.
- Rationale discussed: keep MCP aligned with the existing secrets lifecycle, with explicit operational reporting rather than a new revocation mechanism. The user selected Option A without adding further conditions.
