# Outbound Delivery

## Durable Delivery Ownership

Record queue custody and platform sends. Only the owner settling or removing custody publishes terminal completion or audit facts, once. Leave identityless or crash-ambiguous sends to recovery.

## Current-Source Completion

Require the explicit or implicit destination and every reported recipient across all physical parts to normalize to the current source. Reject mixed or contradictory receipts. Preserve plugin semantics for absent metadata. Never widen transcript-mirror or restart-receipt ownership.

## Guardrails

- Follow the [source-comment rule](../../../AGENTS.md#design). Express delivery guarantees as assertions about queue custody and transport receipts.
- Test arguments, media, aliases and payload normalization with pure helpers. Mock only the boundary under test, not broad partial `importActual()` modules. Cover runtime in focused integration tests.
- Discover plugin media/actions only for plugin parameters, never standard sends.

## Verification

- Shared helper change: run `src/channels/plugins/contracts/outbound-payload.contract.test.ts`
  and `src/infra/outbound/message-action-execution*.test.ts`.
