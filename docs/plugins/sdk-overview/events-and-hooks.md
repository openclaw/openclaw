---
summary: "Typed lifecycle hooks and the decision rules each hook applies"
title: "Plugin SDK events and hook semantics"
sidebarTitle: "Events and hook semantics"
read_when:
  - You are subscribing to a typed lifecycle hook from a plugin
  - You need to know whether a hook result is terminal
  - You are projecting Gateway cron state into an external scheduler
---

How to subscribe to lifecycle hooks, and how core applies each hook result. Part
of the [Plugin SDK overview](/plugins/sdk-overview).

## Events and lifecycle

| Method                                       | What it does                  |
| -------------------------------------------- | ----------------------------- |
| `api.on(hookName, handler, opts?)`           | Typed lifecycle hook          |
| `api.onConversationBindingResolved(handler)` | Conversation binding callback |

See [Plugin hooks](/plugins/hooks) for examples, common hook names, and guard
semantics.

## Published session cards

A card plugin gives published sessions a video preview. Without usable media, the Gateway serves its image card. The plugin receives only the public title, agent ID, and an opaque publication ID. OpenClaw handles share authorization and serves the poster, player, and video from the same HTTPS origin.

| Hook                        | Event                                 | What to do                                                                                                                                         |
| --------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public_session_published`  | `{ publicationId, title }`            | Start rendering the title and return promptly. The hook can repeat for the same publication ID.                                                    |
| `public_session_card_media` | `{ publicationId, title, revision? }` | Return already-prepared media, or nothing for agents your plugin does not handle. For a requested revision, return exactly those bytes or nothing. |

Both hooks receive `{ agentId }` as context. The first plugin result wins, in priority order.

Return `{ video, poster, width, height, revision }`, optionally with a `title` and X handle `site`:

- `video` is H.264 MP4 (up to 4 MiB) and `poster` is PNG (up to 2 MiB), both as `Uint8Array`.
- Both use the declared dimensions, at most 4096 pixels per side.
- `revision` is the lowercase SHA-256 hash of the MP4.
- While a custom title renders, return a ready generic clip with `pending: true`.

## Hook decision semantics

`before_model_resolve` can return `fallbacksOverride: string[]` alongside
`providerOverride` and `modelOverride`. An explicit list replaces the run's fallback
chain; `[]` disables model fallback. The first defined value for each field wins in
descending priority order, with registration order breaking ties. See
[Local model routing](/plugins/hooks/prompt-and-session#restrict-a-run-to-local-models).

`before_install` runs only in the plugin runtime. For an allow, warn, or block
decision that covers CLI and Gateway installs and updates, use
`security.installPolicy`.

These results are final: lower-priority handlers do not run. Returning `false`
counts as no decision, not as an override.

| Hook               | Final result                                                      |
| ------------------ | ----------------------------------------------------------------- |
| `before_tool_call` | `{ block: true }`                                                 |
| `before_install`   | `{ block: true }`                                                 |
| `message_sending`  | `{ cancel: true }`                                                |
| `reply_dispatch`   | `{ handled: true, ... }`, which also skips default model dispatch |

- `message_received`: use the typed `threadId` field for thread or topic routing. Keep `metadata` for channel-specific extras.
- `message_sending`: use the typed `replyToId` and `threadId` fields before channel-specific `metadata`.
- `gateway_start`: use `ctx.config`, `ctx.workspaceDir`, and `ctx.getCron?.()` for startup state. Cron may still be loading.
- `cron_reconciled`: rebuild your full external cron projection after startup or a scheduler reload. It includes `reason` and `enabled` (which can be `false`), and `ctx.getCron?.()` returns the current scheduler. Pass `ctx.abortSignal` to your work. A plugin-only hot reload does not repeat this event.
- `cron_changed`: a job changed. Treat `scheduled` and `removed` as hints to read again, not as an ordered log. `event.nextRunAtMs` is absent when the job has no next wake, and a removed event still carries the deleted job.

For an external wake scheduler, debounce `cron_changed`, then reread everything from
the scheduler you captured in `cron_reconciled`, not from the `cron_changed`
context. Handlers can overlap and finish in any order. Let OpenClaw decide what is
due and run it.

For a complete adapter with retry and shutdown, see
[Safe external cron projection](/plugins/hooks/lifecycle#safe-external-cron-projection).
