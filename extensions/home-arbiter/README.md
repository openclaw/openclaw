# Home Task Arbiter

This optional extension makes Home's task-routing contract explicit and deterministic.

## Contract

A request has one immutable `requestId`, owner, objective, scope and next action.

- Explicit **new** work emits one `sessions.create` outbox action.
- Explicit **continue** work emits one `steer` action against the existing active task.
- Ambiguous or status-only input emits no action. A decision model may classify it, but the policy receives only a typed intent.
- Repeating the same request returns the same dispatch; it never creates a second task.
- A `sessions.create` result of `unknown` is preserved as unknown. The arbiter never blindly retries an effect whose outcome is unclear.
- Completion requires verified evidence with at least one acceptance check.
- Settlement is fail-closed unless the host injects a trusted `verifyEvidence` implementation; the plugin entry point does not invent verification from a caller-supplied boolean.
- A replacement cannot retire the old task until the replacement is accepted (`queued` or `working`).

The `before_agent_run` hook recognizes an explicit `[[home-task:<taskId>]]` binding and fails closed unless the task is active, bound to the current session, and owned by the current sender. Runs without that marker are outside this contract path; they are not silently treated as task work. The `agent_end` hook is observation-only; a successful model turn is not completion evidence.

## Gateway methods

- `home.task.request` — classify/record one request and return its idempotent outbox action.
- `home.task.settle` — apply verified completion evidence.
- `home.task.reconcile` — reconcile a dispatch as `started`, `not_started`, or `unknown` without blindly retrying.
- `home.task.replace` — retire an old task only after its replacement is accepted.
- `home.task.snapshot` — read the current contract/outbox snapshot.
- `home.task.scorecard` — read report-only delivery metrics.

The first slice keeps the arbiter core pure and exposes a JSON snapshot/restore boundary. It does **not** claim process-restart durability, automatic session creation, or broad adoption by itself. A production rollout must provide a durable host-backed store, a trusted evidence verifier, and an explicit caller that consumes the outbox through the existing `sessions.create`/steering RPCs. The current plugin intentionally rejects settlement until that verifier is injected; this prevents a caller from turning `verified: true` into proof. Direct prompt steering remains unsupported for unrelated work.

## Local evaluation

`src/eval.test.ts` runs a bounded factory scenario against `test-fixtures/sample-app/test.mjs`. The fixture is deliberately local and dependency-free: its output becomes evidence only after the test verifier checks the expected acceptance text. This proves the arbiter state machine and scorecard without dispatching a real session, calling GitHub, or changing a repository. The production decision model must emit one of the typed intents before calling `home.task.request`; ambiguous prompts are denied rather than guessed.
