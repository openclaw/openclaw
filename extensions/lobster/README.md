# Lobster (plugin)

Adds the `lobster` agent tool as an **optional** plugin tool.

## Install

```bash
openclaw plugins install @openclaw/lobster
```

Restart the Gateway after installing or updating the plugin.

## What this is

- Lobster is a standalone workflow shell (typed JSON-first pipelines + approval/input checkpoints).
- This plugin integrates Lobster with OpenClaw _without core changes_.
- Input checkpoints return the question and schema; resume with `responseJson` containing the user's answer as JSON. See [structured input](https://docs.openclaw.ai/tools/lobster#structured-input).

The tool's optional `cwd` is relative to the Gateway working directory. Nonblank
values preserve leading and trailing whitespace as part of the directory name;
blank values use the Gateway working directory.

Workflow file paths also preserve their literal spelling, so `" wf.lobster"`
does not select `wf.lobster`. The embedded runtime still requires a supported
file extension; a space after `.lobster` is rejected rather than trimmed.

## Enable

Because this tool can trigger side effects (via workflows), it is registered with `optional: true`.

Allow it for an agent:

```json
{
  "agents": {
    "entries": {
      "main": {
        "default": true,
        "tools": {
          "alsoAllow": [
            "lobster" // plugin id (enables all tools from this plugin)
          ]
        }
      }
    }
  }
}
```

`alsoAllow` adds `lobster` to the agent's tool profile. If the agent already has an `alsoAllow`
list, add `lobster` to it instead. A new list replaces the global `tools.alsoAllow` for this agent,
so repeat any tools you added there.

If you use an `allow` list, global or for one agent, add `lobster` to it instead, unless your profile
leaves `lobster` out. An `allow` list can only limit the profile's tools. See
[tool policy](https://docs.openclaw.ai/gateway/config-tools/tool-policy).

## Using `openclaw.invoke` (Lobster → OpenClaw tools)

Some Lobster pipelines may include a `openclaw.invoke` step to call back into OpenClaw tools/plugins (for example: `gog` for Google Workspace, `gh` for GitHub, `message.send`, etc.).

For this to work, the OpenClaw Gateway must expose the tool bridge endpoint and the target tool must be allowed by policy:

- OpenClaw provides an HTTP endpoint: `POST /tools/invoke`.
- The request is gated by **gateway auth** (e.g. `Authorization: Bearer …` when token auth is enabled).
- The invoked tool is gated by **tool policy** (global + per-agent + provider + group policy). If the tool is not allowed, OpenClaw returns `404 Tool not available`.

### Allowlisting recommended

To avoid letting workflows call arbitrary tools, set a tight allowlist on the agent that will be used by `openclaw.invoke`.

If you added `alsoAllow` in [Enable](#enable), replace it with this `allow` list. The config
rejects both in the same place.

Example (allow only a small set of tools):

```jsonc
{
  "agents": {
    "entries": {
      "main": {
        "default": true,
        "tools": {
          "allow": ["lobster", "web_fetch", "web_search", "gog", "gh"],
          "deny": ["gateway"],
        },
      },
    },
  },
}
```

Notes:

- If `tools.allow` is omitted or empty, it behaves like "allow everything (except denied)". For a real allowlist, set a **non-empty** `allow`.
- Tool names depend on which plugins you have installed/enabled.

## Security

- Runs Lobster in process via the published `@clawdbot/lobster/core` runtime.
- Does not manage OAuth/tokens.
- Uses timeouts, stdout caps, and strict JSON envelope parsing.

## Docs

- https://docs.openclaw.ai/tools/lobster

## Package

- Plugin id: `lobster`
- Tool: `lobster`
- Package: `@openclaw/lobster`
- Minimum OpenClaw host: `2026.4.25`
