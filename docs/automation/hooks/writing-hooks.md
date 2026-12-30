---
summary: "Hook directory layout, the handler contract, reply delivery, and the HOOK.md metadata fields"
read_when:
  - You are writing a new internal hook and need the file layout
  - You need the handler signature, event fields, or reply-delivery boundary
  - You need the `HOOK.md` frontmatter and `metadata.openclaw` contract
title: "Writing hooks"
---

Hook file layout, the handler contract, reply delivery, and the `HOOK.md` metadata fields. Part of the [Hooks](/automation/hooks) guide.

## Writing hooks

This example replies to a reset command and writes a line to the log.

### Hook structure

Run these commands on the Gateway host. They assume the default state directory. If
`reset-greeting` already exists, choose another name.

```bash
mkdir -p ~/.openclaw/hooks/reset-greeting

cat > ~/.openclaw/hooks/reset-greeting/HOOK.md <<'HOOK'
---
name: reset-greeting
description: "Confirm that a reset hook ran"
metadata:
  { "openclaw": { "events": ["command:new", "command:reset"] } }
---

# Reset greeting

Send a short confirmation after an authorized reset command.
HOOK

cat > ~/.openclaw/hooks/reset-greeting/handler.js <<'HANDLER'
export default function handler(event) {
  if (event.type !== "command" || !["new", "reset"].includes(event.action)) {
    return;
  }

  console.log("[reset-greeting] reset hook ran");
  event.messages.push("Reset hook ran.");
}
HANDLER
```

A hook needs `HOOK.md` and a handler file. OpenClaw uses the first file it finds, in
this order: `handler.ts`, `handler.js`, `index.ts`, `index.js`.

Enable and load it:

```bash
openclaw hooks info reset-greeting
openclaw hooks enable reset-greeting
```

Send `/new` in a disposable conversation on a configured chat channel that can
route replies, such as a direct message to the bot. Expect **Reset hook ran.**
in that conversation and `[reset-greeting] reset hook ran` in Gateway logs.
`/reset` triggers the same example. Normal command authorization still applies.

Use an ordinary OpenClaw conversation, not an ACP-bound thread. Control UI/webchat
and the `sessions.reset` RPC do not show the reply, although the log line still
appears. See [Reply delivery](/automation/hooks/writing-hooks#reply-delivery).

Disable the example when finished:

```bash
openclaw hooks disable reset-greeting
```

Disabling leaves the files in place. To use a workspace directory instead, put
the two files in `<workspace>/hooks/reset-greeting/`, then enable the hook.

### Handler implementation

A handler exports a function returning `void` or `Promise<void>`. OpenClaw uses the
default export unless `metadata.openclaw.export` names another export. Returned
values do not block, cancel, or change the operation.

Every event has these fields:

| Field        | Meaning                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `type`       | Family: `command`, `session`, `agent`, `gateway`, or `message`                                                         |
| `action`     | Action within the family, such as `new` or `compact:before`                                                            |
| `sessionKey` | Session correlation key; Gateway events use a Gateway key instead                                                      |
| `timestamp`  | JavaScript `Date` when the event object was created                                                                    |
| `context`    | Event-specific data described under [Event context highlights](/automation/hooks/event-types#event-context-highlights) |
| `messages`   | Initially empty string array; only certain producers consume it as replies                                             |

Fields vary by event, and `cfg` is not always present. Changing the context has no
effect, except for `context.bootstrapFiles` in `agent:bootstrap`.

### Reply delivery

Pushing to `event.messages` is not a general send-message API:

| Event                                                | What happens to `event.messages`                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/new` and `/reset` in chat                          | Strings are joined with blank lines and sent as a reply to the same channel, account, and thread |
| Gateway session reset or create calls                | Handlers run, but messages are not sent                                                          |
| `session:compact:before` and `session:compact:after` | Sent only when the caller supports compaction notices                                            |
| All other events                                     | Ignored                                                                                          |

A missing recipient, unsupported route, or send policy can prevent a reply. Append
messages before the handler finishes. To control normal agent replies or cancel
sends, use a [typed plugin hook](/plugins/hooks).

### HOOK.md format

`HOOK.md` uses YAML frontmatter followed by human-readable Markdown:

```markdown
---
name: my-hook
description: "Short description of what this hook does"
homepage: https://example.com/my-hook
metadata:
  { "openclaw": { "emoji": "🔗", "events": ["command:new"], "requires": { "bins": ["node"] } } }
---

# My Hook

Explain the side effects, configuration, and verification steps here.
```

`name` defaults to the directory name; use a unique, stable name.
`description` is shown in reports. The following fields belong under
`metadata.openclaw`.

The older `metadata.clawdbot` block is ignored. If a `HOOK.md` still uses it, rename
the block to `openclaw`. OpenClaw does not rewrite the file.

| Field              | Contract                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events`           | Event-key array. At least one is needed to register a handler.                                                                                        |
| `export`           | Function export name; defaults to `default`.                                                                                                          |
| `hookKey`          | Config-entry key; defaults to the hook name.                                                                                                          |
| `emoji`            | Display emoji.                                                                                                                                        |
| `homepage`         | Documentation URL; overrides top-level `homepage`, `website`, or `url`.                                                                               |
| `os`               | Allowed Node platform names, for example `darwin`, `linux`, or `win32`.                                                                               |
| `requires.bins`    | Every named executable must be on `PATH`.                                                                                                             |
| `requires.anyBins` | At least one named executable must be on `PATH`.                                                                                                      |
| `requires.env`     | Every named variable needs a nonblank process value or per-hook `env` value.                                                                          |
| `requires.config`  | Every dotted config path must be truthy.                                                                                                              |
| `always`           | Bypass binary, environment, and config requirements; does not bypass OS or enablement policy.                                                         |
| `install`          | Informational only; does not install dependencies. `kind` is `bundled`, `npm`, or `git`; optional `id`, `label`, `package`, `repository`, and `bins`. |

Use `hooks.internal.entries.<hookKey>.enabled` to turn a hook on or off, not an
`enabled` flag in `HOOK.md`. In `requires.config`, `workspace.dir`,
`browser.enabled`, and `browser.evaluateEnabled` count as true when absent.
