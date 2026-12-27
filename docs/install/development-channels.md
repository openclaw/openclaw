---
summary: "Choose a release channel, switch between channels, and install a specific version"
read_when:
  - You want to switch between stable/extended-stable/beta/dev
  - You want to pin a specific version, tag, or SHA
title: "Release channels"
sidebarTitle: "Release Channels"
---

OpenClaw has four update channels:

| Channel           | You get                                                                                                                         | Installs as            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `stable`          | The latest release. Recommended for most people.                                                                                | npm package (`latest`) |
| `extended-stable` | A supported release from an earlier month. It shows update hints when `update.checkOnStart` is on, but never updates by itself. | npm package only       |
| `beta`            | The newest of the latest beta and the latest stable release.                                                                    | npm package (`beta`)   |
| `dev`             | The current `main` branch. It can be incomplete or broken. Do not use it for production.                                        | Git checkout           |

## Switching channels

```bash
openclaw update --channel stable
openclaw update --channel extended-stable
openclaw update --channel beta
openclaw update --channel dev
```

The channel is saved to `update.channel` only when the update succeeds. An explicit
`--channel` also switches the install type:

| Channel           | From an npm install                                                                | From a Git checkout                          |
| ----------------- | ---------------------------------------------------------------------------------- | -------------------------------------------- |
| `stable`          | Installs `latest`.                                                                 | Switches to the npm package.                 |
| `extended-stable` | Installs the exact `extended-stable` version. Never falls back to another channel. | Not supported. The checkout stays unchanged. |
| `beta`            | Installs `beta`, or `latest` when beta is missing or older.                        | Switches to the npm package.                 |
| `dev`             | Switches to a Git checkout and builds it.                                          | Rebases on upstream `main` and builds.       |

In a Git checkout with a saved stable or beta channel, plain `openclaw update` stays on Git
and uses the matching release tag.

For `dev`, the checkout is `~/openclaw`, or `$OPENCLAW_HOME/openclaw` when `OPENCLAW_HOME`
is set. To use another directory, set `OPENCLAW_GIT_DIR`.

### Updating from a fork or another remote

By default, Git updates use `origin`, or your only remote. To follow another remote, set Git
tracking. If you have several remotes and none is `origin`, you must do this first:

```bash
git branch --set-upstream-to=<remote>/<branch> main
```

Without a local `main` branch, set `branch.main.remote` and `branch.main.merge` with
`git config`. Use a full ref such as `refs/heads/main` for the merge value.

<Tip>
To keep stable and dev in parallel, use two separate checkouts and point each gateway at its own.
</Tip>

## One-off version or tag targeting

Use `--tag` to install a specific version, npm tag, or package spec once. Your saved channel
does not change:

```bash
# Install a specific version
openclaw update --tag 2026.4.1-beta.1

# Install from the beta tag
openclaw update --tag beta

# Install a specific npm package spec
openclaw update --tag openclaw@2026.4.1-beta.1
```

- `--tag` works only for npm installs. Git installs ignore it.
- `--channel dev` takes precedence over `--tag`.
- `--tag main` is rejected. Use `openclaw update --channel dev`.
- `--tag beta` always installs the `beta` tag, even when stable is newer.
- OpenClaw asks before it installs an older version. Pass `--yes` to skip the question.

## Dry run

Preview what `openclaw update` would do without making changes:

```bash
openclaw update --dry-run
openclaw update --channel beta --dry-run
openclaw update --tag 2026.4.1-beta.1 --dry-run
openclaw update --dry-run --json
```

It shows the channel, target version, planned actions, and whether you would have to confirm
a downgrade.

## Plugins and channels

`openclaw update` also updates your plugins to match the channel:

- `dev` uses the bundled copy from the checkout when a plugin has one.
- `stable` and `beta` use the npm or ClawHub package. `beta` picks the newer of the plugin's beta and latest versions.
- `extended-stable` installs official npm plugins at the same version as OpenClaw.
- Plugins you pinned to a version or range keep the pin.

## Checking current status

```bash
openclaw update status
```

This shows the channel and why it was chosen, the install type, the current version,
available updates, and the last update run.

Plain `openclaw status` does not fetch from Git. If it shows
`update check stale: last update fetch failed`, run `openclaw update status` or
`openclaw update` again.

<a id="tagging-best-practices" />

The macOS app may not be available for every beta or dev build.

<a id="macos-app-availability" />

## Related

- [Updating](/install/updating)
- [Installer scripts](/install/installer)
- [Release policy](https://github.com/openclaw/openclaw/blob/main/contributing/reference/RELEASING.md) - how releases are cut and published into these channels
