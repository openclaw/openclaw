# Embedded Runner Test Performance

## Guardrails

- Follow the [source-comment rule](../../../../AGENTS.md#design) in runner tests. Keep prompt and transcript text used as test inputs intact.
- Reserve full `runEmbeddedAttempt` tests for interactions. Test derived fields through the production helper.
- Preserve context-engine checks for `sessionKey`, `sessionTarget`, token budget/count, prompt cache and routing.

## Verification

- When slimming, run `run/attempt.test.ts` and the touched context-engine test.
