---
summary: "How OpenClaw installs plugin packages and resolves plugin dependencies"
read_when:
  - You are debugging plugin package installs
  - A plugin fails to load because a dependency is missing
  - You are packaging a plugin and need to declare its dependencies
title: "Plugin dependency resolution"
sidebarTitle: "Dependencies"
---

OpenClaw installs plugin dependencies only when a plugin is installed, updated, or
repaired. Gateway startup and config reload never run a package manager.

<a id="responsibility-split" />
<a id="host-peer-dependency" />

If you write a plugin:

- List runtime packages in the plugin's `dependencies` or `optionalDependencies`.
  `devDependencies` are not installed.
- Plugins that import `openclaw/plugin-sdk/*` declare `openclaw` as a peer
  dependency. OpenClaw links the host package for you.

## Install roots

| Source             | Location                                                       |
| ------------------ | -------------------------------------------------------------- |
| npm                | `~/.openclaw/npm/projects/<encoded-package>`                   |
| git                | `~/.openclaw/git`                                              |
| ClawHub or archive | `~/.openclaw/extensions`. Dependencies are installed with npm. |
| Local directory    | Copied or referenced. Dependencies are not installed.          |

<Warning>
These directories are not caches. Deleting one removes every plugin installed in it.
Exclude them from cleanup scripts.
</Warning>

npm installs run in the plugin's own project directory with:

```bash
cd ~/.openclaw/npm/projects/<encoded-package>
npm install --omit=dev --omit=peer --legacy-peer-deps --ignore-scripts --no-audit --no-fund
```

### npm-pack tarball installs

`openclaw plugins install npm-pack:<path.tgz>` installs a local `npm pack` tarball
the same way as a registry package. Use it to test a plugin package before you
publish. A raw archive or directory install does not test the same dependency setup.

A plugin installed from a local tarball does not get the trust of an official
plugin. Test behavior that depends on that trust with the published package.

### Missing runtime imports

If a plugin fails at runtime with a missing import, add the package to the plugin's
`dependencies` or `optionalDependencies`. Running `npm install` inside
`~/.openclaw/npm/projects/<encoded-package>` is only a temporary fix: the next
install or update recreates the project.

### Verify a package tarball

Before you publish, inspect the tarball:

```bash
npm pack --pack-destination /tmp
tar -xOf /tmp/<plugin-package>.tgz package/package.json
tar -tf /tmp/<plugin-package>.tgz | grep '^package/dist/'
```

For dependency changes, also verify a production install can resolve the
runtime packages without dev dependencies:

```bash
tmpdir=$(mktemp -d)
(
  cd "$tmpdir"
  npm init -y >/dev/null
  npm install --package-lock-only --omit=dev --omit=peer --legacy-peer-deps --ignore-scripts /tmp/<plugin-package>.tgz
)
rm -rf "$tmpdir"
```

### git installs

git installs clone or refresh the repository, then run:

```bash
npm install --omit=dev --ignore-scripts --no-audit --no-fund
```

## Local plugins

OpenClaw does not install dependencies for local plugin directories. Install them in the
plugin directory before you load it.

## Startup and reload

If a dependency is missing, the plugin fails to load. For an official external plugin,
the error names the repair command; for other external plugins it asks you to reinstall
or update the plugin package, then restart the Gateway.

```bash
openclaw plugins install <source> --force
openclaw doctor --fix
```

A plain install stops at `plugin already exists` whenever the recorded install target is
occupied: npm projects under `~/.openclaw/npm/projects/<encoded-package>`, archive and
ClawHub directories under `~/.openclaw/extensions`, and git checkouts all stay in place
after the first install. So the hint is built from the plugin's own install record: an
npm, ClawHub, or `git:` record supplies the recorded target, and the hint names the
replacement form with that target plus `--force`. Reusing the record keeps a saved
version selector, so `--force` replaces the same package instead of moving to the
catalog's current release. A record that cannot name a reinstallable target, such as a
bare git checkout, gets the offline `openclaw plugins update <id>` form instead. Plugins
with no install record, such as a plugin your config references but never installed,
keep the plain catalog install command.

`openclaw plugins update <id>` installs dependencies when it brings in a new package
version, but it is offline-only: stop the Gateway, run the update, then start the Gateway
again. `--dry-run` works while the Gateway runs. An unchanged version can skip the
reinstall and leave a missing transitive dependency in place; to replace the package,
[reinstall the plugin](/cli/plugins/install#force-confirmation-and-reinstall-vs-update).

`doctor --fix` can recover downloadable plugins that your config references but that
are not installed. It does not repair the dependencies of a local plugin.

### Nested dependency missing under preserve-symlinks

Known issue in OpenClaw 2026.9.33 and later
([#175591](https://github.com/openclaw/openclaw/issues/175591)): if the
Gateway's Node process runs with `--preserve-symlinks` or
`NODE_PRESERVE_SYMLINKS=1`, an external plugin can fail during register on
every Gateway start even though its installed package is complete. The missing
package belongs to one of the plugin's nested dependencies, and the importing
path is under the Gateway's `plugin-captures` directory:

```text
[gateway] [plugins] plugin failed during register: runtime dependencies are missing for externally distributed plugin Discord; Reinstall the official external plugin from its saved install record with: openclaw plugins install npm:@openclaw/discord@2026.12.17 --force, or run: openclaw doctor --fix. (Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'mdast-util-to-string' imported from ~/.openclaw/tmp/plugin-captures/<id>/captures/<build>/package-0/node_modules/@openclaw/discord/node_modules/mdast-util-from-markdown/lib/index.js)
```

Reinstalling or updating the plugin does not help, because the installed package
already has every file.

To check whether the Gateway runs with the flag:

- Run `openclaw gateway status`. Look for `--preserve-symlinks` in the
  `Command:` line.
- Status does not print `NODE_OPTIONS` or `NODE_PRESERVE_SYMLINKS`. Open the
  file shown as `Service file:`, and any environment file it loads, and look
  for either variable. On Linux, `systemctl --user cat openclaw-gateway` prints
  the unit and its drop-ins; use `systemctl cat <unit>` for a system unit.
- For a foreground Gateway, check `NODE_OPTIONS` and `NODE_PRESERVE_SYMLINKS`
  in the shell that starts it.

To work around it, remove `--preserve-symlinks` from the service command and
from `NODE_OPTIONS`, and remove `NODE_PRESERVE_SYMLINKS=1`. After editing a
systemd unit, run `systemctl --user daemon-reload` (or
`sudo systemctl daemon-reload` for a system unit). Then restart the Gateway and
confirm the channel loads:

```bash
openclaw gateway restart
openclaw channels status
```

## Bundled plugins

The [plugin inventory](/plugins/plugin-inventory) lists which plugins ship in the
core package and which install separately. Bundled plugins need no dependency
install.

In a source checkout, use `pnpm install` followed by `pnpm build`. Plain
`npm install` at the repository root does not work. Rebuild to pick up source edits.
The build finds plugin packages from Git's tracked files, so add new packages and
entry files to the Git index before you build.

| Install shape                                   | Where bundled plugins load from                   |
| ----------------------------------------------- | ------------------------------------------------- |
| Global npm install                              | The installed `openclaw` package                  |
| Git checkout plus `pnpm install` + `pnpm build` | `dist/extensions`, then `dist-runtime/extensions` |
| Unbuilt source checkout                         | `extensions/<id>`                                 |

### Native imports from a standalone source build

These steps apply to plugin packages under `extensions/` in a source checkout.

Build one package, including one that Git does not track yet:

```bash
node scripts/lib/plugin-npm-runtime-build.mjs extensions/<package>
```

| `package.json` field           | Purpose                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw.build.staticAssets`  | Files to copy into `dist`. Sources under `node_modules/<package>/...` come from the plugin's installed dependency. A missing file fails the build.                                                                               |
| `openclaw.build.workerEntries` | Private worker source files, such as `./src/store.worker.ts`. The build emits them at matching paths, such as `dist/src/store.worker.js` (`.cjs` for CommonJS packages). A worker is not a plugin entrypoint or a public export. |

To import a built `extensions/<package>/dist` directly with Node, the package needs
a `node_modules/openclaw` link. pnpm normally creates it. If it is missing, run this
from the checkout root:

```bash
node scripts/lib/plugin-npm-runtime-build.mjs --prepare-native-import extensions/<package>
```

This needs root SDK output in `dist/plugin-sdk`, the package's own build output, and
`openclaw` in the package's `peerDependencies` or `dependencies`. It does not
rebuild anything or install third-party packages.

## Legacy cleanup

Older versions kept plugin dependencies in shared `plugin-runtime-deps` directories,
and before 2026.5.28 in `~/.openclaw/npm/node_modules`. `openclaw doctor --fix`
removes broken links that point into `plugin-runtime-deps`. It does not delete the
shared directories, because another installation or profile may still use them.

## Related

- [Manage plugins](/plugins/manage-plugins)
- [Building plugins](/plugins/building-plugins)
- [Plugin inventory](/plugins/plugin-inventory)
- [Dependency locking](/gateway/security/dependency-locking)
