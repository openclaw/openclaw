---
summary: "Declare cloud project setup and lifecycle commands with a host-mode devcontainer file"
title: "Cloud environment file"
read_when: "You want repository-defined setup or startup commands for cloud sessions."
doc-schema-version: 1
---

Commit `.devcontainer/devcontainer.json` to set up a repository on cloud workers. OpenClaw runs the commands directly on the machine, in the workspace, as the worker user. It does not start a container.

## Recipe precedence

OpenClaw uses the first match in the session's Git commit:

1. `.devcontainer/devcontainer.json`.
2. `.devcontainer.json` at the repository root.
3. An executable `.openclaw/worktree-setup.sh`.
4. Built-in JavaScript lockfile detection.

Devcontainer files accept comments and trailing commas. A devcontainer file wins even if it has no commands. An invalid file is an error, not a fallback. Uncommitted recipes are not used in shared snapshots. An administrator must authorize repository setup.

## Lifecycle and snapshots

| Property               | When it runs                                                | In the snapshot?   |
| ---------------------- | ----------------------------------------------------------- | ------------------ |
| `onCreateCommand`      | Initial checkout preparation, before `updateContentCommand` | Filesystem results |
| `updateContentCommand` | Initial preparation and in-place refresh to a new commit    | Filesystem results |
| `postCreateCommand`    | First session binding on each worker, after enrollment      | No                 |
| `postStartCommand`     | At binding, after `postCreateCommand` when present          | No                 |

Commands run before the first turn, on new machines and on machines started from a snapshot. If the snapshot already has the same commit, the first two are skipped. For a newer commit, only `updateContentCommand` runs again. A suspended session gets a new worker, so the last two run again.

Each command can be a shell string, an array, or an object whose named commands run in parallel. All must succeed. Make them safe to repeat.

`containerEnv` and `remoteEnv` set plain, non-secret values for these commands only. `remoteEnv` wins, and `null` removes a variable. Variable substitution is not supported.

## Minimal example

```jsonc
{
  "updateContentCommand": ["npm", "ci"],
  "postCreateCommand": "npm run build",
  "postStartCommand": "npm run dev > /tmp/project-dev.log 2>&1 &",
  "remoteEnv": { "NODE_ENV": "development" },
}
```

Start servers in `postStartCommand`. Snapshots save files, not running processes.

## Ignored properties

Other Dev Container properties are ignored with a note. These include `image`, `build`, `dockerComposeFile`, `runArgs`, `mounts`, `remoteUser`, `features`, `hostRequirements`, and `customizations`.

## Built-in detection

Without a devcontainer file or setup script, OpenClaw uses the first matching lockfile:

| Lockfile                  | Preparation                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `pnpm-lock.yaml`          | Enable user-writable Corepack shims, then `pnpm install --frozen-lockfile`                                        |
| `yarn.lock`               | Enable user-writable Corepack shims, then `yarn install --immutable` for Berry or `--frozen-lockfile` for Classic |
| `package-lock.json`       | `npm ci`                                                                                                          |
| `bun.lock` or `bun.lockb` | `bun install --frozen-lockfile`, or skip with a note when Bun is absent                                           |

Without a recognized lockfile, nothing is installed. Bun must already be on the machine. Linux gets [Node.js automatically](/gateway/cloud-workers/setup-and-bundle-installation#automatic-linux-node-toolchains).

If a detected install fails, the session still starts, without a snapshot. If one of your declared commands or your setup script fails, dispatch stops.

## Setup secrets

Request secrets by name in the `secrets` map, up to 16:

```jsonc validate=false
{ "secrets": { "NPM_TOKEN": { "description": "Private registry access" } } }
```

An operator must first map the same name in the profile's `settings.setupSecrets`. An unmapped name fails before commands run. The repository cannot choose which stored secret or host is used.

Your commands see a placeholder, not the real value. OpenClaw inserts the credential only for HTTPS requests to approved hosts, and only while the command runs. A server you leave running cannot use it.

Setup secrets need a coordinator-owned Linux lease, a machine class, and Crabbox's egress helper. Without them, setup fails. See [Configure setup secrets](/gateway/config-cloud-workers#setup-secrets).

## Related

- [Cloud workers](/gateway/cloud-workers)
- [Warm images](/gateway/cloud-workers/warm-images)
- [Worker setup](/gateway/cloud-workers/setup-and-bundle-installation)
