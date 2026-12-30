---
summary: "Inspect plugin and dependency runtime hazards without activating the plugin"
title: "Plugin runtime compatibility"
read_when:
  - You are preparing a plugin for Node, Bun, or a compiled desktop host
  - An install reports a runtime compatibility warning
---

`openclaw plugins lint` reports code in a plugin or its dependencies that may not
work on Node, Bun, or a compiled desktop host. It does not import or run the plugin.
OpenClaw makes the same check when a code plugin is installed, before activation:

```bash
openclaw plugins lint --root ./my-plugin
openclaw plugins lint --root ./my-plugin --json
```

Install the plugin's dependencies first. The check covers production, optional, and
peer dependencies, but not development dependencies, tests, or `openclaw` itself. Each
warning names the package, version, source file, line, and rule.

In JSON output, `complete` says whether every selected file and package manifest was
inspected, not whether the plugin is compatible. Missing required dependencies and
malformed dependency metadata make it false. Missing optional dependencies do not.

## What the warnings mean

| Rule                      | Hazard                                                                               | Prefer                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `builtin-patch`           | Replacing or deleting an existing built-in member, or changing a protected prototype | Owned wrappers, subclasses, and instance metadata                                   |
| `host-patch`              | Changing process-wide functions or Node module exports                               | `api.logger`, local fetch wrappers, provider transport hooks, and diagnostic events |
| `loader-patch`            | Replacing module loaders or module-resolution hooks                                  | The host plugin loader and documented SDK entrypoints                               |
| `runtime-code-generation` | Calling `eval`, `Function`, or Node VM compilation APIs                              | Emitted JavaScript or parsing the relevant language                                 |
| `scan-incomplete`         | A read, parse, symlink, or inspection limit prevented complete source coverage       | Inspect the named files or package separately                                       |

A plugin's own class named `Array`, reads of built-in members, and ordinary new
properties on extensible built-ins do not cause warnings.

<a id="warnings-and-host-qualification" />

## What to do about a warning

Warnings do **not** block installation, require approval, or change
`security.installPolicy`.

A warning can point at code that never runs, and a clean report does not prove
compatibility: computed aliases, generated strings, and native addons can escape the
check. Test activation, SDK calls, imports, disabling, and reload on each host runtime
you support.
