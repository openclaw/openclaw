# Agent Runtime And Tests

## Guardrails

- Describe enabled capabilities, next actions and optional feature discovery without extra turns. Derive references from enabled tools. Drop stale arguments.
- Test performance: [openclaw-test-performance](../../.agents/skills/openclaw-test-performance/SKILL.md).
- Test schemas, capabilities, routing and discovery with light typed public artifacts, not direct plugin imports or cold runtimes. Isolate expensive bootstrap and runners while preserving runtime fallbacks.
- Spawn/session/requester-origin normalization: deterministic, runtime-free; test channel-prefix parsing. Channel descriptors: [channels](../channels/AGENTS.md).
- Model/tool selection: [availability and selection](../plugins/AGENTS.md#availability-and-selection).
- Moving slow integration coverage: preserve + test exact production composition in named helper.
- Module mocks: pass the real module through or annotate `// mock-isolation:` (`check:test-mock-exports`); reset only mutated state.
- Append transcript messages only through awaited `SessionManager.appendMessageAsync`; it assigns `parentId` and persists. Never write transcript rows directly.

## Client Capability Scope

- List attached tools from recorded session operator capabilities, not turn or host flags. Execute with current client authority and verify the live recipient ([capabilities](../../docs/gateway/protocol/handshake.md#client-capabilities)). Portable backend artifacts need no display client.
- Cache by connection/session. Share only stable provider metadata. Test selection changes with two distinct clients on one backend.

## Run Authority

- After runtime selection, reuse one [admission](../gateway/AGENTS.md#operator-admission) across turn retries and fallbacks. Lifecycle `finally` closes every exit, including unsupported recovery.
- Bind exact authority to harness capabilities, tool binding, preparation, execution, hooks and approvals. Retained handles reject calls after closure, replacement, release, abort, claim loss or rotation. Active calls may finish unless signaled to abort.
- One resolver must run listed models across turns, `/model`, spawn, isolated/utility calls, `agent --local` and `sessions.create`, except [outdated Codex](../plugins/AGENTS.md#model-listing).
- Use the signed-in runtime and credential. Never silently switch runtime or API billing. Allow documented fallbacks only. Core asks for native consent once at setup. Chats, approvals and subagents honor it.

## Source Reply Completion

- `agent-run-terminal-reply.ts` prepares `meta.terminalReply` and full payloads. Every terminal producer publishes both. Delivery, channels and UI never reparse.
- `isSilentReplyText(text)` matches only the trimmed whole `NO_REPLY`, case-insensitively. Terminal and streaming producers also recognize that token when model framing markers are its only surrounding content; prepared visible replies are not reclassified. Without `<final>`, terminal preparation alone also accepts the exact token after the last reasoning close if `stripReasoningTagsFromMarkdown` leaves only that token.
- Terminal, stream and history recognize the exact token or one leading control line inside `<final>` after optional inline reasoning. Producers strip one leading `NO_REPLY\n` or standalone trailing token line case-insensitively. Leading wins. Show the remainder without reclassification.
- Stored readers honor display, phase, endTurn and final-source-mirror facts before checking authored assistant text. Never classify user text.
- `resolveCommandReplyExpectation` owns required internal results. Consume `reply-completion.ts` reconciliation. Recover empty finals. Silence needs no delivery proof and never proves delivery, clears failure or cancels work.
- The host counts only settled, complete, non-dry-run current-source delivery. Reactions require `final: true` and a nonempty addition on the current channel, account, conversation and message. Acknowledgments, progress, removals and no-ops never count. Keep `final: false` sends for duplicate suppression only.
