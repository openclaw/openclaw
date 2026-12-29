---
summary: "Selecting and enabling internal hooks, and how the Gateway discovers them across sources"
read_when:
  - You are enabling internal hooks or narrowing which ones load
  - You need the master switch and selection rules for directory hooks
  - You need discovery precedence across bundled, plugin, managed, extra, and workspace sources
title: "Hook configuration and discovery"
---

How to enable and select internal hooks, and where the Gateway looks for them. Part of the [Hooks](/automation/hooks) guide.

## Configuration

For a predictable selection, enable named hooks rather than turning on broad
discovery:

```json
{
  "hooks": {
    "internal": {
      "enabled": true,
      "entries": {
        "command-logger": { "enabled": true },
        "session-memory": { "enabled": false }
      }
    }
  }
}
```

The master switch and selection rules for directory-loaded hooks are:

| Configuration                                                                 | Selection                                                                                                                                   |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooks.internal.enabled: false`                                               | Internal hooks are off.                                                                                                                     |
| No master flag and no enabled entries, extra directories, or tracked installs | Gateway skips directory-hook loading.                                                                                                       |
| Named entries, with master flag omitted or true                               | Enabled names form an allowlist; `enabled: true` on the master does not broaden it. An entry without `enabled: false` contributes its name. |
| Master flag true with no named entries or named installs                      | Open-ended discovery of eligible hooks.                                                                                                     |
| Tracked hook packs declaring hook names                                       | Those names join the selection; an explicit per-hook `enabled: false` still disables a non-plugin hook.                                     |
| Nonempty `load.extraDirs`, or a tracked install without a hook-name list      | Open-ended discovery, not a selection restricted to that directory or pack.                                                                 |

Workspace hooks always need `entries.<hookKey>.enabled: true`, even with open-ended
discovery. Settings are read under `hookKey`; the CLI resolves a hook's name and
writes the correct key for you. Adding the first named entry can narrow a
previously broad selection, so check existing hooks first.

Entries accept `enabled` (boolean), `env` (string-to-string map), and any fields the
handler defines. OpenClaw does not validate handler-defined fields. For example:

```json
{
  "hooks": {
    "internal": {
      "entries": {
        "my-hook": {
          "enabled": true,
          "env": { "MY_HOOK_LABEL": "example" }
        }
      }
    }
  }
}
```

Per-hook `env` satisfies eligibility checks but **does not change `process.env`**.
On events that carry config, a handler can read it from
`event.context.cfg?.hooks?.internal?.entries?.["my-hook"]?.env`. Do not log entire
config objects.

<Warning>
`hooks.internal.handlers` is retired and fails config validation. Before running
`openclaw doctor --fix`, move each registered module into a managed or workspace
hook directory with `HOOK.md` and a handler. Doctor removes the old registrations;
it does not create the files. If the config had only legacy handlers, it also
removes `hooks.internal.enabled: true` to avoid broad discovery.
</Warning>

## Hook discovery

When two hooks share a **name**, these rules decide which one loads:

| Source            | Location and collision behavior                                                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundled           | Shipped with OpenClaw.                                                                                                                                                  |
| Plugin            | Hook directories declared by active plugins; can replace bundled names.                                                                                                 |
| Managed           | `<stateDir>/hooks/`, normally `~/.openclaw/hooks/`; can replace bundled and plugin names.                                                                               |
| Extra directories | `hooks.internal.load.extraDirs`; same source policy as managed hooks. Later extra directories win over earlier ones; the managed directory wins over extra directories. |
| Workspace         | `<workspace>/hooks/`; can add names but cannot replace bundled, plugin, or managed names. Explicit opt-in required.                                                     |

Bundled, managed, workspace, and plugin hook locations are collection directories:
discovery looks one level down for hooks, or for packages whose `package.json`
declares `openclaw.hooks`.

An `hooks.internal.load.extraDirs` path can be a collection directory, a single
hook's directory, or a pack root. A pack loads only the hook paths it declares,
including nested paths such as `./hooks/my-hook`.

For example, to load `/opt/openclaw-hook-library/my-hook/HOOK.md` directly, add that
hook's directory:

```json
{
  "hooks": {
    "internal": {
      "load": {
        "extraDirs": ["/opt/openclaw-hook-library/my-hook"]
      }
    }
  }
}
```

To scan the whole library instead, add `/opt/openclaw-hook-library`. Only add
trusted directories: any extra path also enables other eligible hooks beyond your
named entries.

Handler files must stay within their hook directory, and package and plugin hook
paths within their package root. Symlinks that leave those boundaries are rejected.

Hook config changes and new hook-pack installs load without a restart in `hybrid`
mode. Hook files are not watched: restart after editing them or updating existing
hook code, then check the hook's side effect.

### Hook packs

A hook pack is a package whose `package.json` declares hook directories in
`openclaw.hooks`. Install a reviewed package or local directory through the
unified installer:

```bash
openclaw plugins install <path-or-spec>
```

For flags, npm restrictions, and trust, see
[Install and update hook packs](/cli/hooks#install-and-update-hook-packs).
