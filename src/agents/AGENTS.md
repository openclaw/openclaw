# Agent Runtime And Tests

Own agent assembly, run authority, focused tests.

## Guardrails

- Prompts, tools, results: describe available capabilities accurately, with context for next useful action and no unnecessary model round trips. Inject cross-tool references from enabled tool set; drop stale model-facing arguments; give new optional features discovery paths.

## Model-Facing Wording

- Applies to any non-deterministic text an agent or model can read: system, runtime, and subagent prompts; tool and parameter descriptions; tool errors or runtime notices returned to models; channel/plugin hints; model profiles; bundled `SKILL.md` files; workspace templates; and docs pages agents consult.
- Prefer deterministic code, tool policy, approval gates, or schema validation over prose band-aids.
- Keep wording calm, lean, and necessary: avoid harsh prohibitions, stop-and-ask caveats, or duplicate text that fails the deletion test or causes models to freeze, pre-refuse, or ask twice on work the user already requested.
- Changes matching `.github/security-review-policy.yml`'s `wording` inventory or carrying an active ClawSweeper wording hold require explicit `/approve-wording-change` maintainer approval on the current head.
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

- Prepare one admitted context after runtime selection. Reuse it for retries and fallbacks within that turn.
- Lifecycle owner's `finally`: close admission on terminal, error, cancellation, unsupported recovery paths.
- Harness host capabilities capture exact admitted authority. Gate tool binding/preparation/execution, hooks, approvals.
- Follow [Gateway operator admission](../gateway/AGENTS.md#operator-admission) for tool authority and handoffs to another operation.
- Retained tools, preparers, callbacks, approval handles: a new call fails after close, replacement, release, abort, claim loss, lifecycle rotation. A call in progress may finish; abort stops it through its signal.
- One model resolver for every entry path (turn, `/model`, spawn, isolated/utility completions, `agent --local`, `sessions.create`): a shown model runs on each of them. Exception: a Codex-harness turn on a model newer than its Codex binary fails as described in [model listing](../plugins/AGENTS.md#model-listing).
- Run on the runtime and credential the user signed in with. Fallback to API-key billing or another runtime happens only where documented, never silently.
- Native-runtime consent: asked once at provider setup by the core owner; channel chats, approvals and subagents honor it.

## Source Reply Completion

- `agent-run-terminal-reply.ts` owns terminal reply preparation and `meta.terminalReply`; every terminal producer publishes the fact and full prepared payloads. `isSilentReplyText(text)` in `auto-reply/tokens.ts` recognizes only a whole final that trims to `NO_REPLY`, ignoring casing. Terminal preparation also treats a reply as silent when the text after its last closing reasoning tag is exactly the token and the reasoning reducer (`stripReasoningTagsFromMarkdown`) leaves only that token; this fallback without a final tag is terminal-only. Terminal preparation, streaming, and stored history recognize the exact token or one leading control line inside `<final>` after optional inline reasoning. Producer preparation strips one leading `NO_REPLY\n`, or a standalone trailing `NO_REPLY` line, ignoring casing, and preserves the remaining answer as visible text. The leading form takes precedence; do not reclassify its suffix. Delivery, channels, and UI consume prepared output and recorded facts, never reparse text. Stored assistant readers honor display/phase/endTurn/final-source-mirror facts before the exact check on the authored answer; never classify user text. `resolveCommandReplyExpectation` owns result-required internal sessions. Empty finals still recover; silence does not clear failures, prove delivery, or cancel pending work. `reply-completion.ts` owns completion reconciliation; callers consume its recorded result.
- Delivery completion remains host-owned: settled, complete, non-dry-run current-source delivery. Terminal reaction: explicit `final: true` + nonempty addition to current channel/account/conversation/message. Acknowledgments, progress/removal/empty reactions, wrong targets, failures, partial delivery, no-ops, dry runs are not delivery proof; explicit silence does not depend on delivery proof.
- A `final: false` text send stays progress. Keep the send for duplicate suppression, not as proof of a final reply.
