# Agent Runtime And Tests

Own agent assembly, run authority, focused tests.

## Guardrails

- Prompts, tools, results: describe available capabilities accurately, with context for next useful action and no unnecessary model round trips. Inject cross-tool references from enabled tool set; drop stale model-facing arguments; give new optional features discovery paths.
- Test performance work: follow [openclaw-test-performance](../../.agents/skills/openclaw-test-performance/SKILL.md).
- Schema, capability, routing, static-discovery tests: lightweight typed artifacts, not cold-loaded plugin/channel/provider runtimes. Keep runtime fallbacks; isolate expensive bootstrap/runners behind injection/narrow helpers.
- Do not add direct bundled-plugin imports to agent tool tests for schema or capability assertions. If the production path needs the same data, promote a small public artifact instead.
- Spawn/session/requester-origin normalization: deterministic, runtime-free; test channel-prefix parsing. Channel descriptors: [channels](../channels/AGENTS.md).
- Model/tool selection: [availability and selection](../plugins/AGENTS.md#availability-and-selection).
- Moving slow integration coverage: preserve + test exact production composition in named helper.
- Module mocks: pass the real module through or annotate `// mock-isolation:` (`check:test-mock-exports`); reset only mutated state.
- Append transcript messages only through awaited `SessionManager.appendMessageAsync`; it assigns `parentId` and persists. Never write transcript rows directly.

## Client Capability Scope

- Attached-client tool listing uses the session's recorded operator capabilities, never the current turn or backend host flags. Execution uses current client authority and checks the live recipient; clients differ. Capabilities ≠ authorization: [client capabilities](../../docs/gateway/protocol/handshake.md#client-capabilities).
- Capability caches: connection/session lifecycles; share only process-stable provider metadata. Never select tools from another client's cached answer.
- Backend portable-artifact tools need no client merely for UI display.
- When capability selection changes, test two different clients on one backend.

## Run Authority

- Prepare one admitted context after runtime selection; retries/fallbacks reuse it, never mint authority.
- Lifecycle owner's `finally`: close admission on terminal, error, cancellation, unsupported recovery paths.
- Harness host capabilities capture exact admitted authority. Gate tool binding/preparation/execution, hooks, approvals.
- Retained tools, preparers, callbacks, approval handles: a new call fails after close, replacement, release, abort, claim loss, lifecycle rotation. A call in progress may finish; abort stops it through its signal.
- One model resolver for every entry path (turn, `/model`, spawn, isolated/utility completions, `agent --local`, `sessions.create`): a shown model runs on each of them. Exception: a Codex-harness turn on a model newer than its Codex binary fails as described in [model listing](../plugins/AGENTS.md#model-listing).
- Run on the runtime and credential the user signed in with. Fallback to API-key billing or another runtime happens only where documented, never silently.
- Native-runtime consent: asked once at provider setup by the core owner; channel chats, approvals and subagents honor it.

## Source Reply Completion

<<<<<<< 873b5918bef7b2d479c8b73acc7dd6ab5d202e62
- `agent-run-terminal-reply.ts` owns terminal reply preparation and `meta.terminalReply`; every terminal producer publishes the fact and full prepared payloads. `isSilentReplyText(text)` in `auto-reply/tokens.ts` recognizes only a whole final that trims to `NO_REPLY`, ignoring casing. Producer preparation strips one leading `NO_REPLY\n`, or a standalone trailing `NO_REPLY` line, ignoring casing, and preserves the remaining answer as visible text. The leading form takes precedence; do not reclassify its suffix. Delivery, channels, and UI consume prepared output and recorded facts, never reparse text. Stored assistant readers honor display/phase/endTurn/final-source-mirror facts before the exact check on raw text; never classify user text. `resolveCommandReplyExpectation` owns result-required internal sessions. Empty finals still recover; silence does not clear failures, prove delivery, or cancel pending work. `reply-completion.ts` owns completion reconciliation; callers consume its recorded result. It also owns which surface hears about a silent turn: `shouldDeliverSilentTurnNotice` + `createSilentTurnNotice()` show a status-only finished-turn marker for authored silence on WebChat, dashboard and direct surfaces; Board, Collector, Subagent, Cron and unaddressed groups stay silent.
=======
- `agent-run-terminal-reply.ts` owns terminal reply preparation and `meta.terminalReply`; every terminal producer publishes the fact and full prepared payloads. `isSilentReplyText(text)` in `auto-reply/tokens.ts` recognizes only a whole final that trims to `NO_REPLY`, ignoring casing. Terminal preparation also treats a reply as silent when the text after its last closing reasoning tag is exactly the token and the reasoning reducer (`stripReasoningTagsFromMarkdown`) leaves only that token (#203424); this fallback without a final tag is terminal-only. Terminal preparation, streaming, and stored history recognize the exact token or one leading control line inside `<final>` after optional inline reasoning. Producer preparation strips one leading `NO_REPLY\n`, or a standalone trailing `NO_REPLY` line, ignoring casing, and preserves the remaining answer as visible text. The leading form takes precedence; do not reclassify its suffix. Delivery, channels, and UI consume prepared output and recorded facts, never reparse text. Stored assistant readers honor display/phase/endTurn/final-source-mirror facts before the exact check on the authored answer; never classify user text. `resolveCommandReplyExpectation` owns result-required internal sessions. Empty finals still recover; silence does not clear failures, prove delivery, or cancel pending work. `reply-completion.ts` owns completion reconciliation; callers consume its recorded result.
>>>>>>> 6a27c358fd6ccffdaa274b0760eb99085835b588
- Delivery completion remains host-owned: settled, complete, non-dry-run current-source delivery. Terminal reaction: explicit `final: true` + nonempty addition to current channel/account/conversation/message. Acknowledgments, progress/removal/empty reactions, wrong targets, failures, partial delivery, no-ops, dry runs are not delivery proof; explicit silence does not depend on delivery proof.
- A `final: false` text send stays progress. Keep the send for duplicate suppression, not as proof of a final reply.
