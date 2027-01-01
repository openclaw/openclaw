---
summary: "Search past conversations and saved memory before a reply when ordinary memory recall is not enough"
title: "Active memory"
read_when:
  - You want to understand what active memory is for
  - You want to turn active memory on for a conversational agent
  - You want to tune active memory behavior without enabling it everywhere
---

Active Memory lets an agent search its memory before it replies. By default it
runs only when a message asks about the past and ordinary memory recall found no
strong match, so most replies stay fast.

Use it for persistent conversations with an agent that has useful long-term
memory, such as preferences, habits, and earlier decisions.

<a id="where-each-section-moved" />
<a id="remember-across-conversations" />
<a id="advanced-active-memory-quick-start" />
<a id="how-it-works" />
<a id="when-it-runs" />
<a id="session-types" />
<a id="session-toggle" />
<a id="how-to-see-it" />
<a id="query-modes" />
<a id="message" />
<a id="recent" />
<a id="full" />
<a id="prompt-styles" />
<a id="model-fallback-policy" />
<a id="speed-recommendations" />
<a id="cerebras-setup" />
<a id="memory-tools" />
<a id="built-in-memory" />
<a id="lancedb-memory" />
<a id="lossless-claw" />
<a id="advanced-escape-hatches" />
<a id="transcript-persistence" />
<a id="configuration" />
<a id="recommended-setup" />
<a id="cold-start-grace" />
<a id="debugging" />
<a id="common-issues" />
<a id="registered-recall-tools-return-openclawverbatim531end" />
<a id="embedding-provider-switched-or-stopped-working" />
<a id="recall-feels-slow-empty-or-inconsistent" />
<a id="first-recall-after-gateway-restart-returns-openclawverbatim551end" />

## Find your page

| Page                                                                           | Read it when                                                                             |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| [Enabling active memory](/concepts/active-memory/enabling)                     | You want to turn it on, or remember across conversations.                                |
| [How active memory works](/concepts/active-memory/how-it-works)                | You want to know which conversations are eligible.                                       |
| [Session controls](/concepts/active-memory/session-controls)                   | You want to pause it, or see what it added to a reply.                                   |
| [Query modes, prompts, and models](/concepts/active-memory/tuning)             | You are balancing recall quality against speed, or picking a recall model.               |
| [Memory tools](/concepts/active-memory/memory-tools)                           | You use built-in memory, LanceDB, or Lossless Claw.                                      |
| [Advanced overrides and transcripts](/concepts/active-memory/advanced-options) | You need a prompt or thinking override, or recall transcripts on disk.                   |
| [Configuration reference](/concepts/active-memory/configuration)               | You need the type, range, or default for a key.                                          |
| [Recommended setup](/concepts/active-memory/recommended-setup)                 | You want a starting configuration, or the first recall after a restart times out.        |
| [Troubleshooting active memory](/concepts/active-memory/troubleshooting)       | It is not running where you expect, or recall is slow, empty, or blocked by tool policy. |

<a id="related-pages" />

## Related

- [Memory architecture](/concepts/memory-architecture)
- [Memory Search](/concepts/memory-search)
- [Memory configuration reference](/reference/memory-config)
- [Plugin SDK setup](/plugins/sdk-setup)
