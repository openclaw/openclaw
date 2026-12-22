---
summary: "Dynamic tools, web search, image loading, turn liveness, and runtime boundaries"
read_when:
  - You want to know which OpenClaw tools reach a Codex turn
  - You are debugging turn liveness or parallel chats
  - You need the ownership split between OpenClaw and Codex
title: "Codex runtime behavior"
sidebarTitle: "Runtime behavior"
---

What Codex and OpenClaw each do during a turn, and what you see in the chat. Part of the [Codex harness](/plugins/codex-harness) guide.

## Dynamic tools and web search

For which OpenClaw tools Codex can call, see [Dynamic tools](/plugins/codex-harness/dynamic-tools). `skills_search` and `skills_read` find and read [installed skills](/tools/skills#search-installed-skills) that didn't fit in the prompt.

### Web search

A turn uses either Codex's hosted `web_search` or OpenClaw's managed `web_search`, never both.

| Situation                                                           | Search used                                  |
| ------------------------------------------------------------------- | -------------------------------------------- |
| Search enabled, no managed provider selected                        | Codex hosted                                 |
| Managed provider selected, or hosted search unavailable or disabled | OpenClaw managed                             |
| Hosted search unavailable and `allowedDomains` set                  | None, so the domain limits can't be bypassed |
| `tools.web.search.enabled: false`, or a run without tools           | None                                         |

- A custom provider can use Codex's `web.run` when it is the app-server's configured provider, `model_providers.<id>.supports_standalone_web_search` is `true`, and it implements the standalone search endpoint.
- `"cached"` search uses live access on unrestricted turns.
- A supervised chat has no hosted search until its model is selected. Retry after that.
- If the native model changes while `/btw` starts, the side question fails. Retry it.

## Inspecting tool output

The Control UI shows a short preview of long tool results. **Show full output**, copy, and download use the saved text, up to 2,000,000 characters for each field. Results over the limit are marked unavailable.

- Tool results are not secret-masked.
- The saved text isn't always what the model saw, because Codex can shorten its history later.
- Calls from a Code Mode script appear once, with the script in their Execution details. A failed script keeps its own row. If two scripts run at once, calls may not be linked to a script.
- Older records can say `OpenClaw truncated Codex native tool output`. The missing text can't be recovered.

## Background text completions

With the default local setup, session titles and memory summaries run in a private temporary Codex home, with a read-only sandbox and no tools, apps, or MCP servers. Your hooks don't run; administrator-managed hooks do. A custom `appServer.command` must be an executable or a Node script. Inline shell commands fail with an isolation error.

With `homeScope: "user"` they use your native Codex account. A remote server that can't prove isolation rejects them when managed hooks apply.

## Image loader ownership

On models that accept images, Codex's own `view_image` opens local files. On text-only models, or without native tools, OpenClaw supplies `view_image` and a vision model describes the image.

- An image that Codex opens isn't sent to you. To share one, the agent puts `MEDIA:<path>` on its own line or uses the `message` tool.
- Images that Codex generates are sent, even with `NO_REPLY`. If delivery is uncertain, you can get a duplicate.
- Restored conversations keep earlier images in place while they fit the context. A `sessions_spawn` child with `context: "fork"` can see them too.

## Turn liveness and timeouts

A quiet Codex turn isn't treated as failed; OpenClaw waits for Codex to report the end. `agents.defaults.timeoutSeconds` limits each attempt, and progress doesn't extend it. See [Timeouts](/plugins/codex-harness/timeouts#timeouts).

If the connection drops, the chat shows a failure that says the task may still be running. Check what it did before you retry. The next turn reconnects.

Use `/reasoning on|off|stream` or **View → Reasoning** to show or hide reasoning summaries.

## Cyber safety notices

The Control UI shows a notice above the composer when Codex reports a cyber-safety delay, a refusal, or a switch to another model. After a refusal, revise the request. After a precaution stop, review the findings first.

Gateway clients get these events on the `notice` stream with `phase: "provider_policy"`, `provider: "openai"`, `category: "cyber"`, and a `state` of `buffering`, `blocked`, `fallback`, `escalated`, `unavailable`, or `cleared`. A suggested fallback model is informational only.

## Automatic Daybreak escalation

When OpenAI refuses a request under its cyber policy, OpenClaw retries it once with **Blue Access on the same model** (`cyberAccessProgram: daybreakBlue`). The provider, account, effort, and speed don't change, and the next turn starts with your selected Access again.

The retry runs only when:

- your account lists Blue for that model
- the turn isn't already on Blue or Red
- the turn has no side effects yet, such as a sent message or a started task

`plugins.entries.codex.config.appServer.cyberFailover.mode: "off"` turns it off. Exact model pins and empty fallback lists don't. After OpenAI denies Blue, OpenClaw skips the retry for `cooloffMs` for that workspace and model. Doctor removes the retired `cyberFailover.model`.

## Parallel chats and thread ownership

Separate chats run at the same time on one Codex app-server, and stopping one doesn't stop the others.

- If subagents are still running when their parent stops or yields, their results still arrive, and you can send another message once the parent turn ends. If a result can't be delivered, OpenClaw writes a note with the child, status, and session key to the parent chat.
- One managed connection runs up to 64 turns at once; extra turns wait in order. It also allows 16 uploads at once with 16 waiting, and 80 connections. When a queue is full, you get a retryable busy error. An upstream connection failure returns HTTP `502`, and a timeout `504`.
- After a provider failure, continue in the same chat or use `/codex resume`.
- Don't change one thread's configuration from several clients at the same time.

## Runtime boundaries

| Codex owns                              | OpenClaw owns                                        |
| --------------------------------------- | ---------------------------------------------------- |
| Model loop, thread resume, compaction   | Channels, delivery, media, session files, transcript |
| Native shell, patch, MCP, and app tools | OpenClaw tools and approvals                         |

OpenClaw can watch or block native tools through [hooks](/plugins/codex-harness/hooks). `gateway_exec` and `gateway_process` run on the Gateway with Secret Store values; those values never reach the native shell. For what plugins can rely on, see the [v1 support contract](/plugins/codex-harness/v1-support-contract).
