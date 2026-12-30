# Bundled plugin dependencies

For maintainers. The public page is [Plugin dependency resolution](https://docs.openclaw.ai/plugins/dependency-resolution).

## Bundled runtime dependencies

OpenClaw-owned npm plugin packages can also publish with explicit
`bundledDependencies`. The npm publish path overlays the runtime dependency
name list, strips dev-only workspace metadata from the published manifest,
stages a separate package directory without source `node_modules`, and runs a
script-free npm install there for runtime dependencies. It then packs or publishes
the plugin tarball with those dependency files included and removes the staging
directory. The pnpm-owned source dependency tree stays unchanged.

When a direct runtime dependency has an approved workspace patch for its exact version, npm and
ClawHub packaging include that dependency from the matching frozen pnpm
install. Packaging verifies the installed patch identity and packs its bytes
into the temporary dependency install, then restores the original public
version specifier in the published manifest. This also applies when bundling
all runtime dependencies is disabled; unrelated dependencies retain their
normal install behavior. With `bundleRuntimeDependencies: false`, every patched
dependency must be explicitly named in the package's `bundleDependencies` or
`bundledDependencies` array. Otherwise packaging stops rather than publishing an
unpatched dependency. An explicit array ships only its selected dependencies and
their required closure; a blanket `true` is not a selective opt-in. A global
bundling request never overrides the native-heavy opt-out. Stale source installs
still stop packaging.

Native-heavy packages (Codex, ACPX, Copilot, llama.cpp,
memory-lancedb, Microsoft Teams, Tlon) opt out with
`openclaw.release.bundleRuntimeDependencies: false`; they still ship a
precisely pinned manifest, but npm resolves runtime dependencies during install
instead of embedding every platform binary in the plugin tarball. The root
`openclaw` package also resolves dependencies at install time and does not
bundle its full dependency tree. See
[dependency locking](https://docs.openclaw.ai/gateway/security/dependency-locking).

## Bundled plugins

Lightweight and core-critical bundled plugins ship as part of OpenClaw. They
should either carry no heavy runtime dependency tree, or move out to a
downloadable package on ClawHub/npm.

For the current generated list of plugins that ship in the core package,
install externally, or stay source-only, see
[Plugin inventory](https://docs.openclaw.ai/plugins/plugin-inventory).

Bundled plugin manifests must not request dependency staging. Large or
optional plugin functionality should be packaged as a normal plugin and
installed through the same npm/git/ClawHub path as third-party plugins.

Internal bundled plugins retain their dependency declarations in their own
manifests. Runtime dependencies that are not compiled into `dist` must also
be declared in the root OpenClaw package's `dependencies` or
`optionalDependencies`, because the root package ships their runtime.
External plugins keep their runtime dependencies plugin-local.

Source-built Docker images are a composed distribution when
`OPENCLAW_EXTENSIONS` selects an otherwise external plugin. The frozen install
first resolves the ordinary root and selected-plugin production trees. Final
artifact materialization then adds the selected plugins' existing exact runtime
pins to the distribution manifest and links those installed identities at both
the root resolution scope and each packaged plugin root. This supports unified
root chunks without transferring the dependencies into the source plugin or
running another install; incompatible existing root bindings fail closed.

Package verification uses build-generated
`dist/runtime-dependency-ownership.json` to identify chunks used only by
plugins. Each entry binds a chunk filename and SHA-256 hash to its owning
plugins; every owner must declare the dependency in its bundled or installed
`@openclaw/<id>` package manifest. Root imports, including root references to
otherwise plugin-owned chunks, still require root dependency declarations.
For candidates built with the metadata producer, missing metadata or changed
chunk bytes cannot grant a plugin exemption.

Release preflight has a compatibility exception for source checkouts that predate
`scripts/lib/runtime-dependency-ownership-build-plugin.mts`. When ownership
metadata is absent, it can attribute individual imports inside generated plugin
regions to that plugin's packaged or trusted source manifest. Imports outside
those regions still require root declarations. A root reference to a chunk
revokes its plugin exemption, including through transitive relative imports.
Hoisted static imports follow the chunk's graph ownership; executable imports
outside plugin regions remain root references. Public package entrypoints always
count as root-owned. Present but invalid metadata never falls back to region ownership. This
verification does not change Node's runtime dependency resolution.

In source checkouts, use `pnpm install` followed by `pnpm build`. OpenClaw
prefers `dist/extensions`, then `dist-runtime/extensions`, and falls back to
`extensions` when neither built tree is available. pnpm owns the source dependency
trees: postinstall and build preparation preserve plugin-local versions and
workspace links. Native Node imports resolve from each plugin package;
packaged bundled runtime still uses the root runtime declarations above.
Rebuild to pick up source edits when using a built tree. Source checkout development is pnpm-only; plain
`npm install` at the repository root does not prepare the pnpm workspace.

The root build discovers plugin packages and additional top-level source entries
from Git's tracked files, preserving spaces and Unicode in filenames. Add new
packages and auto-discovered entry files to the Git index before building. The
standalone build below also supports packages that are not yet tracked.

| Install shape                                   | Bundled plugin location                              | Dependency owner                                       |
| ----------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------ |
| Global npm install                              | Built runtime tree inside the package                | Root OpenClaw package for internal bundled runtime     |
| Git checkout plus `pnpm install` + `pnpm build` | `dist/extensions`, then `dist-runtime/extensions`    | Root runtime declarations plus plugin manifests        |
| Unbuilt source checkout                         | `extensions/<id>` fallback when no built tree exists | pnpm workspace with explicit root runtime dependencies |
| `openclaw plugins install ...`                  | Managed npm project/git/ClawHub root                 | The plugin install/update flow                         |

For the global npm row, use
`npm install -g openclaw --allow-scripts=openclaw` on npm 12 or npm 11.16+.
On npm 11.15 and earlier, omit `--allow-scripts=openclaw`. Plugin dependency
convergence remains intentionally script-disabled and continues to use the
`--ignore-scripts` commands above.

### Native imports from a standalone source build

To import an already-built `extensions/<package>/dist` directly with Node, use
the host link installed by pnpm. If that link is missing, explicitly prepare it
from the source checkout root:

```bash
node scripts/lib/plugin-npm-runtime-build.mjs --prepare-native-import extensions/<package>
```

This requires existing root SDK output in `dist/plugin-sdk` and the selected
package's standalone runtime output. If the package output is missing, build
it first with `node scripts/lib/plugin-npm-runtime-build.mjs extensions/<package>`.
The standalone build runs the selected package's asset build command and copies
its declared `openclaw.build.staticAssets` into `dist`, including for new packages
that are not yet tracked by Git. Missing declared source files fail the build.

Root and standalone builds resolve sources under `node_modules/<package>/...`
from the plugin's installed dependency, including hoisted installs. These are
physical package paths; subpath export maps do not restrict the declared assets.
A missing file in the selected dependency does not borrow another installed version.

Declare private worker source files in `openclaw.build.workerEntries`, using
package-relative paths such as `./src/store.worker.ts`. The standalone build
emits them at matching paths under `dist`, such as `dist/src/store.worker.js`
(`.cjs` for CommonJS packages). These entries are also included when the plugin
is selected for the root bundled build. Declaring a worker does not register it
as a plugin entrypoint or add a public package export.

The preparation command does not rebuild either output or execute plugin code.
It only links the checkout as `node_modules/openclaw` for a real immediate
source package that declares `openclaw` in `peerDependencies` or `dependencies`.
It does not install third-party dependencies; those must already be available
through the pnpm workspace.

Preparation refuses symlinked package paths, unsafe manifests, and conflicting
dependency paths instead of reporting success. Ordinary package builds remain
artifact-only. Postinstall and root build preparation preserve source
plugin-local `node_modules`, including this link. Runtime loading never performs
this setup or runs a package manager.
