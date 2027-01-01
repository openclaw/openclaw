# Packaging

`openclaw` will pin this loader in `optionalDependencies` once the packages are on npm. The loader
lists one `@openclaw/iroh-node-<platform>` package per napi target, all at the loader's version, so
a package install downloads only the matching binary. On a target without a prebuilt package the
install still succeeds and OpenClaw ID reports its transport as unavailable. Source checkouts load
an in-place build through the Gateway's existing loader fallback.

`.github/workflows/iroh-node.yml` builds every target, packs the loader and platform packages
with `napi create-npm-dirs` and `napi artifacts`, and checks the version lock.
The full Linux job runs `cargo deny --locked check licenses` across all targets with default
features, including `portmapper`. Review new licenses in `deny.toml` before packing. To publish, push a
`release-publish/iroh-node-v<version>` tag on a `main` commit and dispatch the workflow on that tag
with `publish: true`. The `npm-publish` environment admits only `release-publish/*` tags, and the
job refuses a tag that is not on `main` or does not match the loader version. Packages publish with
npm provenance, platform packages first. Bump the crate version, the loader's
`optionalDependencies` and the `openclaw` pin together.

Land order: this workflow first, then the first publish, then the `openclaw` pin together with its
`pnpm-lock.yaml` resolution and a `minimumReleaseAgeExclude` entry for `@openclaw/iroh-node` and
`@openclaw/iroh-node-*`. Release packing needs a lockfile resolution for every root dependency, so
the pin cannot land before the packages exist on npm.

For local development, run `pnpm build:iroh` from the repository root. It uses this
crate's pinned Rust toolchain and skips a current native binary. This is not part
of the default build. See [source checkout setup](https://docs.openclaw.ai/gateway/remote#openclaw-id-from-a-source-checkout).

## Alternatives considered

| Option                                                   | Why not first                                                                                                                                                              |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundle every `.node` file in the `openclaw` tarball      | About 70 MB raw for seven targets, paid by every install                                                                                                                   |
| Download the binary at first use, pinned by SHA-256      | A second distribution channel next to npm; offline installs break                                                                                                          |
| Wait for an upstream fix in `@number0/iroh` (`iroh-ffi`) | Best long-term outcome, but the timing is not ours, and upstream ships no darwin-x64 build. File the fix upstream anyway, and drop this package if upstream reaches parity |
