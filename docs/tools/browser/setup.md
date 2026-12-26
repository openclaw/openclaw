---
summary: "Quick start commands, plugin enablement, agent tool policy, and the missing-command fix"
title: "Browser setup"
read_when:
  - You are starting the OpenClaw browser for the first time
  - The agent reports the browser tool as unavailable
  - The `openclaw browser` command is missing after an upgrade
---

## Quick start

```bash
openclaw browser --browser-profile openclaw doctor
openclaw browser --browser-profile openclaw doctor --deep
openclaw browser --browser-profile openclaw status
openclaw browser --browser-profile openclaw start
openclaw browser --browser-profile openclaw open https://example.com
openclaw browser --browser-profile openclaw snapshot
```

- **"Browser disabled"**: the plugin or `browser.enabled` is off. See
  [Plugin control](#plugin-control).
- **`openclaw browser` is unknown, or the agent has no browser tool**: see
  [Missing browser command or tool](#missing-browser-command-or-tool).
- **Other errors**: follow the command in the error message. If it gives no reason, run
  `openclaw doctor` and check the Gateway logs.

## Plugin control

The `browser` tool is a bundled plugin. It needs both `plugins.entries.browser.enabled`
and `browser.enabled`, which are on by default. Disable the plugin to replace it with
another one that registers the same tool name:

```json5
{
  plugins: {
    entries: {
      browser: {
        enabled: false,
      },
    },
  },
}
```

This removes the `openclaw browser` CLI, the `browser.request` Gateway method, the agent
tool, and the control service. Your `browser.*` config stays intact.

Browser settings apply without a Gateway restart when hot reload is on. See
[Browser configuration](/tools/browser/configuration#configuration).

## Agent guidance

`tools.profile: "coding"` includes `web_search` and `web_fetch`, but not the `browser`
tool. To let the agent and its sub-agents use the browser, add it:

```json5
{
  tools: {
    profile: "coding",
    alsoAllow: ["browser"],
  },
}
```

For a single agent, use `agents.entries.*.tools.alsoAllow: ["browser"]`.
`tools.subagents.tools.allow: ["browser"]` alone is not enough, because the profile filter
applies first.

The plugin includes a `browser-automation` skill that agents load for multi-step work.
Agents report logins, 2FA, CAPTCHAs, and camera or microphone prompts as manual steps for
you.

To save tokens on long pages, have the agent use a selector-scoped snapshot or an
`act:evaluate` that returns only the relevant text. Efficient snapshots omit most prose.

## Missing browser command or tool

If `openclaw browser` is unknown, `browser.request` is missing, or the agent reports the
browser tool as unavailable, the usual cause is a `plugins.allow` list without `browser`.
Restarting does not fix this. Add it to your existing list:

```json5
{
  plugins: {
    allow: ["telegram", "browser"],
  },
}
```

Then run `openclaw plugins enable browser`.

A root `browser` block, such as `browser.enabled=true` or `browser.profiles.<name>`, also
activates the plugin under a restrictive `plugins.allow`. A block that contains only
`browser.extensionRelay.allowLegacyAuth=false` does not. Removing `plugins.allow` restores
the default.

## Related

- [Browser](/tools/browser)
- [Browser configuration](/tools/browser/configuration)
- [Browser troubleshooting](/tools/browser/troubleshooting)
