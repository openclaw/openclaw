---
summary: "Internal hooks: install, write, and verify automation for commands and lifecycle events"
read_when:
  - You want event-driven automation for /new, /reset, /stop, or session and Gateway events
  - You want to write, install, enable, or debug an internal hook
  - You need to understand hook discovery, event data, or reply delivery
title: "Hooks"
doc-schema-version: 1
---

# Hooks

Internal hooks are small JavaScript or TypeScript handlers that run in the
Gateway process when OpenClaw emits an event. Use them to save session context,
log reset commands, or perform short side effects during message and session
lifecycle events. OpenClaw includes [bundled hooks](/automation/hooks/bundled-hooks)
for common tasks; you do not need to write a plugin to use them.

## Choose the right surface

| You want to…                                                                                                   | Use                                                                     |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Save context on `/new`, log commands, or react to session and message events                                   | **Internal hooks** (`HOOK.md` plus a handler), described here           |
| Modify prompts, intercept tools, control replies, or use lifecycle contracts with priorities and return values | **[Plugin hooks](/plugins/hooks)** through `api.on(...)`                |
| Let another service start work through an HTTP request                                                         | **[Webhooks](/automation/cron-jobs#webhooks)**                          |
| Export telemetry rather than change behavior                                                                   | **[Diagnostic events](/gateway/logging#diagnostics-and-opentelemetry)** |

`hooks.internal` configures this page's event handlers; `hooks.enabled` configures
HTTP webhooks. Internal event names such as `message:received` differ from plugin
hook names such as `message_received`.

<Warning>
Internal hooks are trusted code, not sandboxed scripts. They run with the
Gateway process's filesystem, network, and environment access. Review hook code
before enabling it, especially code from a workspace or downloaded package.
</Warning>

## Quick start

Start with `command-logger`: it needs no extra binaries or model calls. Run these
commands on the **Gateway host**, with the same profile and config as that Gateway:

```bash
openclaw hooks list
openclaw hooks info command-logger
openclaw hooks enable command-logger
```

The default `hybrid` [reload mode](/gateway/configuration#reload-modes) applies
hook config changes without a restart. With reload mode `off`, run
`openclaw gateway restart`, or restart a foreground Gateway yourself. Add
`--agent <id>` when your configuration has multiple agents and no implicit owner.

In a conversation you can safely reset, send `/new` or `/reset` as an authorized
user. Then inspect the log on the Gateway host:

```bash
tail -n 5 ~/.openclaw/logs/commands.log
```

Look for a new JSON line with `"action":"new"` or `"action":"reset"`, a recent
`timestamp`, and that conversation's `sessionKey`. With a custom state directory,
read `<stateDir>/logs/commands.log` instead.

The log contains session and sender identifiers. Disable the hook after trying
it if you do not want to retain those records:

```bash
openclaw hooks disable command-logger
```

### Eligible, enabled, and loaded

A hook runs only when all three are true:

- **Requirements satisfied**: the hook's OS, binaries, environment, and config
  requirements pass on that host.
- **Enabled by config**: workspace hooks always need an explicit opt-in; bundled
  and managed hooks do not when broad discovery is on.
- **Loaded**: the running Gateway selected the hook and imported its handler.

The CLI's `ready`, `eligible`, and `loadable` fields cover only the first two. They
do **not** prove that the Gateway loaded the handler or that its event has fired.
After changes, check the actual side effect or hook-specific log.

If a selected handler cannot load after a config reload, the previous handlers stay
active. Reload does not replay `gateway:startup`.

### Local, remote, and agent scope

`hooks list`, `info`, and `check` ask the selected Gateway. If an implicit local
Gateway is unavailable, they inspect local files instead. A configured remote
Gateway or explicit `OPENCLAW_GATEWAY_URL` has no such fallback.

`hooks enable` and `hooks disable` always change **local config**. Run them on the
Gateway host to change that host's hooks.

`--agent <id>` selects the workspace to inspect. It does not limit a hook to that
agent: the saved `hooks.internal.entries.<hookKey>` entry is global, and a handler
must filter the event's agent or session itself. See
[Hook discovery](/automation/hooks/configuration#hook-discovery).

## Plugin hooks

Hooks that a plugin provides appear as `plugin:<id>` in `hooks list`. Enable or
disable the owning plugin instead of using `hooks enable` or `hooks disable`.

The legacy `api.registerHook` API registers internal events only. Registering names
such as `before_tool_call`, `message_received`, or `session_start` with it logs a
warning; use `api.on(...)` from the [Plugin hooks](/plugins/hooks) reference.

## Best practices

Handlers for one event run one after another: family listeners first, then exact
listeners, in registration order. A thrown error is logged and later handlers still
run. There is no priority option. Different events can overlap.

There is no handler timeout, automatic retry, or exactly-once guarantee. A restart
can lose work in progress. So:

- Keep side effects short, await your own work, and set timeouts on network calls.
- Make operations safe to repeat.
- Filter unrelated events early.
- Do not log message bodies, whole config objects, or credentials. Protect output
  files and set retention.
- For durable jobs, use an [automation](/automation/cron-jobs). For timers,
  watchers, sockets, and clients, use a plugin service with a shutdown step.

## CLI reference

See [`openclaw hooks`](/cli/hooks) for every public report and toggle option,
JSON output fields, exit behavior, and install/update aliases.

## Detailed topics

| Page                                                                | Read it when                                                                            |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Writing hooks](/automation/hooks/writing-hooks)                    | You are writing a hook and need the file layout, handler contract, or `HOOK.md` fields. |
| [Hook configuration and discovery](/automation/hooks/configuration) | You are enabling hooks, narrowing the selection, or tracing discovery across sources.   |
| [Bundled hooks](/automation/hooks/bundled-hooks)                    | You want a shipped hook and need its behavior, options, and checks.                     |
| [Hook event types and context](/automation/hooks/event-types)       | You need an event key's trigger, wait behavior, or context fields.                      |
| [Hook troubleshooting](/automation/hooks/troubleshooting)           | A hook is not discovered, not eligible, or not executing.                               |

<a id="where-each-section-moved" />

## Section index

- <a id="writing-hooks" />[Writing hooks](/automation/hooks/writing-hooks#writing-hooks)
- <a id="hook-structure" />[Hook structure](/automation/hooks/writing-hooks#hook-structure)
- <a id="handler-implementation" />[Handler implementation](/automation/hooks/writing-hooks#handler-implementation)
- <a id="reply-delivery" />[Reply delivery](/automation/hooks/writing-hooks#reply-delivery)
- <a id="hook.md-format" /><a id="hook-md-format" />[HOOK.md format](/automation/hooks/writing-hooks#hook-md-format)
- <a id="configuration" />[Configuration](/automation/hooks/configuration#configuration)
- <a id="hook-discovery" />[Hook discovery](/automation/hooks/configuration#hook-discovery)
- <a id="hook-packs" />[Hook packs](/automation/hooks/configuration#hook-packs)
- <a id="bundled-hooks" />[Bundled hooks](/automation/hooks/bundled-hooks#bundled-hooks)
- <a id="boot-md" />[boot-md](/automation/hooks/bundled-hooks#boot-md)
- <a id="boot-md-details" />[boot-md details](/automation/hooks/bundled-hooks#boot-md-details)
- <a id="bootstrap-extra-files" />[bootstrap-extra-files](/automation/hooks/bundled-hooks#bootstrap-extra-files)
- <a id="bootstrap-extra-files-config" />[bootstrap-extra-files config](/automation/hooks/bundled-hooks#bootstrap-extra-files-config)
- <a id="command-logger" />[command-logger](/automation/hooks/bundled-hooks#command-logger)
- <a id="command-logger-details" />[command-logger details](/automation/hooks/bundled-hooks#command-logger-details)
- <a id="compaction-notifier" />[compaction-notifier](/automation/hooks/bundled-hooks#compaction-notifier)
- <a id="compaction-notifier-details" />[compaction-notifier details](/automation/hooks/bundled-hooks#compaction-notifier-details)
- <a id="session-memory" />[session-memory](/automation/hooks/bundled-hooks#session-memory)
- <a id="session-memory-details" />[session-memory details](/automation/hooks/bundled-hooks#session-memory-details)
- <a id="event-types" />[Event types](/automation/hooks/event-types#event-types)
- <a id="event-context-highlights" />[Event context highlights](/automation/hooks/event-types#event-context-highlights)
- <a id="message-context" />[Message context](/automation/hooks/event-types#message-context)
- <a id="troubleshooting" />[Troubleshooting](/automation/hooks/troubleshooting#troubleshooting)
- <a id="hook-not-discovered" />[Hook not discovered](/automation/hooks/troubleshooting#hook-not-discovered)
- <a id="hook-not-eligible" />[Hook not eligible](/automation/hooks/troubleshooting#hook-not-eligible)
- <a id="hook-not-executing" />[Hook not executing](/automation/hooks/troubleshooting#hook-not-executing)

## Related

- [CLI Reference: hooks](/cli/hooks)
- [Plugin hooks](/plugins/hooks)
- [Webhooks](/automation/cron-jobs#webhooks)
- [Configuration](/gateway/config-hooks#hooks)
- [Agent workspace](/concepts/agent-workspace)
- [Standing orders](/automation/standing-orders)
