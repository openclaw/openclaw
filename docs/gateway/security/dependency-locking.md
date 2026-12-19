---
summary: "How OpenClaw reviews dependency changes and packages plugin runtime dependencies"
read_when:
  - You are reviewing dependency changes or supply-chain risk
  - You are validating root or plugin npm packages before publishing
  - You want to understand bundled plugin dependencies
title: "Dependency locking"
---

Read this page as a dependency reviewer or a release engineer: it covers reviewing dependency changes for supply-chain risk, and validating root and plugin npm packages before publishing.

OpenClaw uses `pnpm-lock.yaml` as its committed product dependency review boundary. It records the resolved dependency graph used by source checkouts and CI, so transitive changes remain visible in code review.

OpenClaw does not commit npm-format locks for product packages or publish them in package tarballs. [npm 12 removed shrinkwrap support](https://github.com/npm/cli/releases/tag/v12.0.0), including the `npm shrinkwrap` command and loading `npm-shrinkwrap.json` from package roots or dependency tarballs.

The trusted ClawHub and Vercel release toolchains are separate exceptions: `.github/release/clawhub-cli/package-lock.json` and `.github/release/vercel-cli/package-lock.json` are committed npm project locks used by release automation. Neither is shipped in an OpenClaw package.

These projects do not inherit root pnpm overrides. The Vercel project uses approved, version-scoped npm overrides for vulnerable upstream pins; remove each override when its owning dependency accepts a fixed version. Lock audits cover resolved package identities, not code already bundled into upstream CLI artifacts.

The ClawHub and Vercel release-tool locks resolve tar 7.5.24, which falls in the affected range for [CVE-2026-140252](https://github.com/advisories/GHSA-25mm-r35j-6hgm). The pinned Vercel CLI still uses the tar 7 streaming parser and its `sync: true` extract option through `@mapbox/node-pre-gyp`, `@vercel/fun`, and `@vercel/container`. `pnpm deps:vuln:gate` continues to report the December 2026 tar advisories for release-tool lockfiles that resolve affected versions.

Vercel's locked Node File Trace uses Glob 14.0.8, which includes the fix for [GHSA-hp5p-9wvv-f553](https://github.com/isaacs/node-glob/security/advisories/GHSA-hp5p-9wvv-f553). The Vercel dependencies that use the tar 7 APIs still need compatible releases before this lock can adopt tar 8 and pick up fixes available only in that line.

## Check dependency advisories

Ordinary pull-request, push, and scheduled CI do not run the production dependency audit. The `security-fast` job runs it only for `workflow_dispatch` IDs beginning with `full-release-validation-` or `release-native-android-`. These release checks and the optional production audit pre-commit hook print audit findings and turn every audit failure into a warning with exit code 0, including unavailable or invalid advisory data. Dependency advisories never block CI, local commits, or release verification.

The separate daily [Dependency Audit workflow](https://github.com/openclaw/openclaw/blob/main/contributing/ci/scheduled-workflows.md#dependency-audit) remains strict: findings, unavailable advisories, or invalid data can leave it red as a triage signal, but it is not a required PR check. Investigate that signal and follow up with a dependency bump on `main`. These zero-install checks query npm bulk advisory data for the product production graph, not upstream repository advisories. A passing result is limited to that source and graph; it does not establish that dependencies are unaffected by all known vulnerabilities.

`pnpm deps:vuln:gate`, used by release dependency evidence, audits the target's product pnpm lock plus each release-tool lock whose package is present in that target. It checks npm advisory data and adds published security advisories from verified public GitHub repositories. Repository mappings come from the manifests for exact locked npm package versions, not a package's latest manifest. The gate verifies that each repository is public before requesting advisories with the explicit `state=published` filter. It does not scan private repositories or unpublished advisories.

Known malware is the only blocking class: a malware advisory anywhere in any audited lockfile fails the gate and stops publication, because it marks a compromised package rather than a vulnerability report. Vulnerability advisories of every severity, in every graph, are recorded without blocking: the gate prints each one as a GitHub Actions warning annotation, and the release dependency evidence summary lists them under "Non-blocking advisory findings". A newly published advisory never delays a release; fix it with a normal dependency bump on `main` after publication. GitHub's `medium` severity maps to `moderate` in these reports. Upstream findings match the npm package identity and affected-version range against exact locked versions; only matches absent from the npm result for the corresponding lockfile and graph are added. Reports retain the source lockfile, so a release-tool finding does not imply product runtime exposure. Missing or invalid locks for declared dependency graphs fail the gate.

Release automation reuses its existing standard `GH_TOKEN` only for GitHub API requests, never for npm registry requests. Local runs without that token use anonymous GitHub requests and their rate limits. No new OpenClaw configuration or operator credential setup is required.

### Interpret coverage

Release artifacts and the GitHub Actions step summary show npm coverage as `checked`, upstream coverage as `checked` or `partial`, mapped package-version counts, checked repository counts, coverage issues, and upstream-only findings. Findings identify their source as `npm-bulk` or `github-repository`; upstream findings also record matched locked versions. Even `checked` coverage is limited to these advisory sources, not a guarantee that all vulnerabilities have been ruled out.

The upstream scan has fixed bounds: 2,500 exact package versions, 4,000 HTTP requests, and five minutes per run. It uses four concurrent requests, up to five pages of 100 advisories per repository, and at most 10,000 advisories per run. Each response is limited to 2 MiB and each request to 15 seconds. It does not retry or reuse stale cached results.

Matching findings from each repository page reserve request capacity across all workers and are checked against GitHub's reviewed advisory ranges before that task continues discovery. This prevents later repository scans from consuming the budget needed to reconcile already-discovered findings. Missing reviewed evidence preserves the publisher's finding and records partial coverage.

Missing or unsupported repository metadata, malformed affected-version ranges, exhausted request or pagination budgets, and request or rate-limit failures produce `partial` upstream coverage, not an unaffected result. Confirmed findings remain in the report under the same policy. Inspect the coverage issue subjects and reasons before interpreting a zero-finding result.

## Published package behavior

Published OpenClaw plugin packages bundle their runtime dependency files in the tarball by default. Those bytes ship with the plugin and work the same way regardless of whether the operator uses npm, pnpm, or Bun.

Native-heavy plugins opt out of runtime dependency bundling because their dependency trees contain platform-specific or large native artifacts. Those plugins resolve dependencies at install time from exact-pinned direct dependencies. The root `openclaw` package also resolves dependencies at install time and does not bundle its full dependency tree.

When preparing a package that carries bundled dependencies, OpenClaw also declares its hoisted optional platform packages as root `optionalDependencies`, using the validated npm dependency graph. This preserves platform filtering on npm 10 global installs, including installs with lifecycle scripts disabled, without removing the patched bundled runtimes.

The bundled Anthropic plugin communicates directly with the separately installed `claude` executable. It does not depend on or copy the Claude Agent SDK into OpenClaw's package. The external ACPX plugin independently declares an ACP adapter that depends on the SDK; ACPX leaves those dependencies to installation from npm instead of bundling them into its published package.

Neither path publishes a lockfile:

- root and plugin tarballs contain neither `npm-shrinkwrap.json` nor `package-lock.json`;
- `pnpm-lock.yaml` remains the reviewed source dependency graph;
- npm package locks exist transiently while OpenClaw validates package graphs, assembles a bundled plugin with `npm ci`, or prepares a cloud worker runtime install. Cloud worker project locks travel separately from the runtime tarball; see [Worker setup and bundle installation](/gateway/cloud-workers/setup-and-bundle-installation).

### Archive compression

OpenClaw imports the public `tar/raw` entry and bundles it so installed packages carry the same archive implementation as source builds. tar 8 drives `node:zlib` directly and has no runtime dependencies, so the `tar` → `minizlib` dependency edge is gone. Keep tar runtime bundling.

`minizlib` remains in development tooling through Sigstore's signing dependencies: `@sigstore/sign` → `make-fetch-happen` → `minipass-fetch` → `minizlib`. OpenClaw uses Sigstore for provenance verification, whose TUF client uses native `fetch` instead of that compression path. OpenClaw does not use the signing path and no longer patches `minizlib`.

tar 8's create-side gzip keeps the portable output the templates rely on: the pack's `portable` option sets the gzip OS byte to `255` (unknown) and omits host-specific header fields, so template archives stay byte-identical across builds.

## Validate npm dependency graphs

The npm-lock checker generates `package-lock.json` in a temporary directory, applies workspace overrides, and rejects any generated registry version absent from `pnpm-lock.yaml`. It preserves `optional` metadata and verifies that every declared `os`, `cpu`, and `libc` constraint matches the pnpm lock. It does not write a lockfile into the checkout.

When a registry mirror supplies only SHA1 metadata, the generator carries the unique SHA512 pin for the exact resolved package name and version from `pnpm-lock.yaml` into the temporary npm lock. Missing or ambiguous pins fail; conflicting strong hashes are not replaced. This preserves the expected archive hash for subsequent download validation, rather than treating the mirror's SHA1 metadata as proof of the archive bytes.

```bash
# Root and every publishable package
pnpm deps:npm-lock:check

# Only packages affected by the current changeset
pnpm deps:npm-lock:check:changed
```

## Inspect a plugin tarball

```bash
npm pack @openclaw/discord@<version> --json --pack-destination /tmp/openclaw-plugin-pack
tar -tf /tmp/openclaw-plugin-pack/openclaw-discord-<version>.tgz | grep '^package/node_modules/'
tar -tf /tmp/openclaw-plugin-pack/openclaw-discord-<version>.tgz | grep -E '^package/(npm-shrinkwrap|package-lock)\.json$' && exit 1 || true
```

The `node_modules` entries prove that the plugin carries its bundled runtime payload. The final check proves that neither npm lockfile format ships in the tarball.

## Related

- [Release performance sweep](https://github.com/openclaw/openclaw/blob/main/contributing/reference/release-performance-sweep.md) - the May 2026 package-size, dependency, and shrinkwrap audit this policy came out of
