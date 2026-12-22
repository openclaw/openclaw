---
summary: "Every active memory key: type, default, range, and meaning."
read_when:
  - You need the type or default for an active memory key
title: "Configuration reference"
---

## Configuration

All keys live under `plugins.entries.active-memory`.

### Main keys

| Key                          | Type                                                                                                 | Default                                                 | Meaning                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                    | `boolean`                                                                                            | -                                                       | Loads the plugin                                                                                                                    |
| `config.enabled`             | `boolean`                                                                                            | `true`                                                  | Global on/off switch, also set by `/active-memory on\|off --global`                                                                 |
| `config.mode`                | `"escalate" \| "always" \| "off"`                                                                    | `"escalate"`                                            | [When recall runs](/concepts/active-memory/how-it-works#when-it-runs)                                                               |
| `config.agents`              | `string[]`                                                                                           | `[]`                                                    | Agent IDs that may use advanced Active Memory                                                                                       |
| `config.model`               | `string`                                                                                             | session model                                           | Model for the recall sub-agent                                                                                                      |
| `config.modelFallback`       | `string`                                                                                             | unset                                                   | Last choice when [no other model resolves](/concepts/active-memory/tuning#model-fallback-policy)                                    |
| `config.allowedChatTypes`    | `("direct" \| "group" \| "channel" \| "explicit")[]`                                                 | `["direct"]`                                            | [Session types](/concepts/active-memory/how-it-works#session-types) that may run recall                                             |
| `config.allowedChatIds`      | `string[]`                                                                                           | `[]`                                                    | If not empty, only these conversations may run recall                                                                               |
| `config.deniedChatIds`       | `string[]`                                                                                           | `[]`                                                    | Conversations that never run recall; overrides both allow settings                                                                  |
| `config.queryMode`           | `"message" \| "recent" \| "full"`                                                                    | `"recent"`                                              | [How much conversation](/concepts/active-memory/tuning#query-modes) recall sees                                                     |
| `config.promptStyle`         | `"balanced" \| "strict" \| "contextual" \| "recall-heavy" \| "precision-heavy" \| "preference-only"` | set by `queryMode`                                      | [How readily](/concepts/active-memory/tuning#prompt-styles) recall returns a memory                                                 |
| `config.toolsAllow`          | `string[]`                                                                                           | set by the memory provider                              | [Recall tools](/concepts/active-memory/memory-tools) the sub-agent may call. Wildcards, `group:*`, and core agent tools are ignored |
| `config.thinking`            | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "adaptive" \| "max"`                | `"off"`                                                 | Thinking level for recall                                                                                                           |
| `config.fastMode`            | `boolean \| "auto"`                                                                                  | inherits agent, session, and model settings             | Fast mode for recall only                                                                                                           |
| `config.promptAppend`        | `string`                                                                                             | unset                                                   | Extra instructions added to the default or replaced prompt                                                                          |
| `config.promptOverride`      | `string`                                                                                             | unset                                                   | Replaces the whole prompt; not recommended                                                                                          |
| `config.timeoutMs`           | `number`                                                                                             | `15000`; `45000` when recall runs through a CLI backend | Time limit for recall (250-120000 ms)                                                                                               |
| `config.setupGraceTimeoutMs` | `number`                                                                                             | `0`                                                     | Extra [startup time](/concepts/active-memory/recommended-setup#cold-start-grace) (0-30000 ms)                                       |
| `config.maxSummaryChars`     | `number`                                                                                             | `220`                                                   | Longest summary added to a reply (40-1000)                                                                                          |
| `config.logging`             | `boolean`                                                                                            | `false`                                                 | Writes active memory logs                                                                                                           |
| `config.persistTranscripts`  | `boolean`                                                                                            | `false`                                                 | Saves [recall transcripts](/concepts/active-memory/advanced-options#transcript-persistence) as JSONL                                |
| `config.transcriptDir`       | `string`                                                                                             | `"active-memory"`                                       | Directory name for saved transcripts                                                                                                |

Use bare Telegram IDs in either list, without `telegram:` or `telegram:group:`.
Use `-1001234567890` for a forum group and all its topics, or
`-1001234567890:topic:42` for one topic. In DMs, a user ID or linked peer ID covers all
of that peer's topics. Use `123:topic:42` for just one. A denial always wins.

### Tuning keys

| Key                                | Type     | Default | Range       | Meaning                                                               |
| ---------------------------------- | -------- | ------- | ----------- | --------------------------------------------------------------------- |
| `config.recentUserTurns`           | `number` | `2`     | 0-4         | Earlier user turns to include in `recent` mode                        |
| `config.recentAssistantTurns`      | `number` | `1`     | 0-3         | Earlier assistant turns to include in `recent` mode                   |
| `config.recentUserChars`           | `number` | `220`   | 40-1000     | Maximum characters per recent user turn                               |
| `config.recentAssistantChars`      | `number` | `180`   | 40-1000     | Maximum characters per recent assistant turn                          |
| `config.cacheTtlMs`                | `number` | `15000` | 1000-120000 | How long an identical query reuses its result, in ms                  |
| `config.circuitBreakerMaxTimeouts` | `number` | `3`     | 1-20        | Pause recall for an agent and model after this many timeouts in a row |
| `config.circuitBreakerCooldownMs`  | `number` | `60000` | 5000-600000 | How long that pause lasts, in ms                                      |
