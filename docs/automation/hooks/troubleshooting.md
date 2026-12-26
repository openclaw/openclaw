---
summary: "Diagnose a hook that is not discovered, not eligible, or not executing"
read_when:
  - "`openclaw hooks list` does not show your hook"
  - A hook reports as not eligible and you need the blocking reason
  - A hook is loaded but its side effect never appears
title: "Hook troubleshooting"
---

Diagnosing a hook that is not discovered, not eligible, or not executing. Part of the [Hooks](/automation/hooks) guide.

## Troubleshooting

### Hook not discovered

Check the report's `workspaceDir` and `managedHooksDir` with
`openclaw hooks list --json`. Confirm you are inspecting the intended host,
profile, and agent.

- Each hook needs `HOOK.md` and one supported handler file.
- For a pack, check that `openclaw.hooks` lists each hook directory directly. Nested
  packs and collections are not followed.
- Check Gateway logs for duplicate names and paths outside the hook directory. A
  workspace hook cannot override a bundled or managed hook.

For the expected folder layouts, see
[Hook discovery](/automation/hooks/configuration#hook-discovery).

### Hook not eligible

```bash
openclaw hooks info my-hook
openclaw hooks list --verbose
```

Check `blockedReason`, missing binaries on the Gateway's `PATH`, environment,
config paths, and OS. A workspace hook is disabled until explicitly enabled.
A hook with no declared events does not load.

### Hook not executing

Check `hooks.internal.enabled`, the configured-name selection, and the hook's
`hookKey` entry and [reload mode](/gateway/configuration#reload-modes). A `ready`
report does not mean the Gateway loaded the hook.

```bash
openclaw logs --follow
```

Look for import/export errors, boundary failures, unknown-event warnings, or
`Hook error [<type>:<action>]`. Trigger the exact event again and check the hook's
side effect. Ordinary chat text does not trigger `command:new`.

If the hook ran but the chat reply is missing, see
[Reply delivery](/automation/hooks/writing-hooks#reply-delivery). For
`session-memory`, wait for the background write and look in that agent's workspace.
