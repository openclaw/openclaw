---
summary: "What to check when active memory does not run, or recall is slow, empty, or blocked."
read_when:
  - Active memory is not showing up where you expect
  - Recall is slow, empty, inconsistent, or policy-disabled
title: "Troubleshooting active memory"
---

## Debugging

If active memory does not run where you expect:

1. Send `/active-memory status`. It shows the session toggle and both
   configuration settings.
2. Confirm that `plugins.entries.active-memory.enabled` is on.
3. For Remember across conversations, confirm that
   `memory.search.rememberAcrossConversations` is on for the agent. If you set
   `config.toolsAllow`, it must include `memory_search`. Run `openclaw doctor` to
   check that your memory provider supports it.
4. For advanced Active Memory, confirm that the agent ID is in `config.agents`.
5. Test in an [eligible conversation](/concepts/active-memory/how-it-works#when-it-runs).
   Groups and channels never use recall across conversations.
6. Set `config.logging: true` and watch the Gateway logs.
7. Run `openclaw status --deep` to check that memory search works.

With logging on, a skipped recall writes `lane-1 skipped reason=...`:

| Reason                                  | Check                                                |
| --------------------------------------- | ---------------------------------------------------- |
| `missing-agent`, `agent-not-configured` | The agent ID, and `config.agents`                    |
| `missing-session-key`                   | The conversation is not a persistent session         |
| `no-recall-tools`                       | The memory provider declares no trigger recall tools |
| `recall-tool-not-allowed`               | The agent's tool policy, and `config.toolsAllow`     |
| `not-private-destination`               | Use a direct or explicit private conversation        |
| `chat-id-not-allowed`                   | `config.allowedChatIds` and `config.deniedChatIds`   |

If recalled memories are noisy, lower `maxSummaryChars` or use a stricter
[prompt style](/concepts/active-memory/tuning#prompt-styles). If recall is too
slow, use a smaller query mode, lower `timeoutMs`, or lower the recent-turn
limits.

## Common issues

Most recall problems come from the embedding provider behind memory search, not
from active memory.

<AccordionGroup>
  <Accordion title="Registered recall tools return `status=policy-disabled`">
    The parent agent is not allowed to use any of the configured recall tools, so
    recall is skipped.

    - Check the agent's profile and `tools.alsoAllow`. Listing a plugin tool in
      `config.toolsAllow` does not authorize it. See the
      [Lossless Claw example](/concepts/active-memory/memory-tools#lossless-claw).
    - Check explicit denies, and provider, agent, and sandbox tool policies.
      `alsoAllow` does not override them. Provider-specific profiles have their
      own `alsoAllow`.
    - Check that `config.toolsAllow` uses the exact tool names. Keep
      `memory_search` for Remember across conversations.
    - Run `openclaw plugins inspect lossless-claw --runtime --json` to confirm the
      plugin registers its tools. This does not show whether the agent may call
      them.

  </Accordion>

  <Accordion title="Embedding provider switched or stopped working">
    If `memory.search.provider` is unset, OpenClaw uses OpenAI embeddings. Set it
    explicitly for Bedrock, DeepInfra, Gemini, GitHub Copilot, LM Studio, local,
    Mistral, Ollama, Voyage, or OpenAI-compatible embeddings.

    If the provider cannot run, `memory_search` may fall back to keyword matching.
    It does not switch to another provider unless you set
    `memory.search.fallback`. See [Memory Search](/concepts/memory-search).

  </Accordion>

  <Accordion title="Recall feels slow, empty, or inconsistent">
    - Send `/verbose on` and `/trace on` to see the status and summary after each
      reply.
    - Look in the Gateway logs for `active-memory: ... start|done`,
      `memory sync failed (search-bootstrap)`, or provider embedding errors.
    - Run `openclaw status --deep` to check the memory backend and index.
    - If you use `ollama`, run `ollama list` to confirm the embedding model is
      installed.

  </Accordion>

  <Accordion title="First recall after gateway restart returns `status=timeout`">
    The model or memory index was still loading when `timeoutMs` ran out. The logs
    show `active-memory timeout after Nms`. Set `setupGraceTimeoutMs` as described
    in [Cold-start grace](/concepts/active-memory/recommended-setup#cold-start-grace).

  </Accordion>
</AccordionGroup>
