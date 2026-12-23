---
summary: "How OpenClaw pins, checks, and packages its npm dependencies"
read_when:
  - You are reviewing dependency changes or supply-chain risk
  - You are validating root or plugin npm packages before publishing
  - You want to know which dependencies a plugin package carries
title: "Dependency locking"
---

Use this page to review OpenClaw's npm supply chain, or to check a package before you install or publish it.

## Published package behavior

| Package                                            | Dependencies                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------- |
| Root `openclaw` package                            | Installed from npm at install time.                                          |
| Most plugin packages                               | Bundled in the tarball. They work the same with npm, pnpm, and Bun.          |
| Native-heavy plugins, and the external ACPX plugin | Installed from npm at install time. Native-heavy plugins pin exact versions. |

`pnpm-lock.yaml` in the source repository is the reviewed record of every resolved version. Published tarballs contain neither `npm-shrinkwrap.json` nor `package-lock.json`, because [npm 12 removed shrinkwrap support](https://github.com/npm/cli/releases/tag/v12.0.0).

## Inspect a plugin tarball

```bash
npm pack @openclaw/discord@<version> --json --pack-destination /tmp/openclaw-plugin-pack
tar -tf /tmp/openclaw-plugin-pack/openclaw-discord-<version>.tgz | grep '^package/node_modules/'
tar -tf /tmp/openclaw-plugin-pack/openclaw-discord-<version>.tgz | grep -E '^package/(npm-shrinkwrap|package-lock)\.json$' && exit 1 || true
```

The first `tar` command lists the bundled dependencies. The second fails if the tarball contains an npm lockfile.

<a id="archive-compression" />

## Check dependency advisories

In a source checkout, run:

```bash
pnpm deps:vuln:gate
```

It checks the product lockfile and the release-tool lockfiles against npm advisories and published GitHub security advisories.

- **Known malware** fails the check and stops a release.
- **Vulnerabilities** of any severity are reported but do not block. They are fixed with a dependency update on `main`.

A [daily audit](https://github.com/openclaw/openclaw/blob/main/contributing/ci/scheduled-workflows.md#dependency-audit) reports new findings between releases.

The release-tool locks in `.github/release/` are not part of any OpenClaw package. If your scanner flags them, for example for tar 7.5.22 (CVE-2026-140252), those files did not come with your install.

### Interpret coverage

`checked` means the source was read in full. `partial` means some packages could not be checked, for example because of missing repository data or a rate limit. Read the listed issues before you trust a result with no findings. Even `checked` covers only these advisory sources.

## Validate npm dependency graphs

This check fails if npm would install a version that is not in `pnpm-lock.yaml`:

```bash
# Root and every publishable package
pnpm deps:npm-lock:check

# Only packages affected by the current changeset
pnpm deps:npm-lock:check:changed
```

## Related

- [Release performance sweep](https://github.com/openclaw/openclaw/blob/main/contributing/reference/release-performance-sweep.md)
- [Plugins](/tools/plugin)
