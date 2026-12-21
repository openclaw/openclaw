---
summary: "Full Release Validation, Package Acceptance, install smoke, and Docker E2E"
title: "Release validation workflows"
read_when:
  - You are coordinating a release validation run or rerun
  - You need to validate a published package or plugin build
---

This page is an index. Release validation is documented on five pages, one
per reader job. Open the page that matches your task.

Full Release Validation retains all six Docker seed lanes, QA Smoke,
and Control UI performance through its normal CI child. Every admitted upstream
main run keeps the published-upgrade survivor; the other five Docker seed lanes
run in ordinary manual/release validation, including npm qualification scopes.
Pull requests and exact-head PR fallbacks omit Docker seed and QA Smoke.
See [full release coverage](release-validation/full-release-validation.md)
for the exact survivor contract and target compatibility limits.

| Page                                                                               | Read it when                                                                                                   |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [Full Release Validation](release-validation/full-release-validation.md)           | The release umbrella: Validation/Tooling SHA binding, release publish, Docker Release, profiles, and recovery. |
| [Live and E2E shards](release-validation/live-and-e2e-shards.md)                   | The named live/E2E shards, their coverage, and the images they run in.                                         |
| [Package Acceptance](release-validation/package-acceptance.md)                     | Validating one installable tarball: jobs, candidate sources, suite profiles, and examples.                     |
| [Install smoke and Docker E2E](release-validation/install-smoke-and-docker-e2e.md) | Install Smoke coverage, the local Docker E2E aggregate and tunables, and release-path chunks.                  |
| [Plugin Prerelease](release-validation/plugin-prerelease.md)                       | The separate, more expensive plugin product/package suite and when it is dispatched.                           |

The [bounded hybrid hosted offload](capacity.md#bounded-hybrid-hosted-offload) applies only to automatic CI first attempts. Full Release Validation, candidate/artifact workflows, and frozen-target workloads retain their existing coverage and runner routes.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/ci/release-validation#suite-profiles` still resolves. Each entry points at the page that now holds the content.

- <a id="full-release-validation" />[Full Release Validation](release-validation/full-release-validation.md#full-release-validation)
- <a id="live-and-e2e-shards" />[Live and E2E shards](release-validation/live-and-e2e-shards.md#live-and-e2e-shards)
- <a id="package-acceptance" />[Package Acceptance](release-validation/package-acceptance.md#package-acceptance)
- <a id="jobs" />[Jobs](release-validation/package-acceptance.md#jobs)
- <a id="candidate-sources" />[Candidate sources](release-validation/package-acceptance.md#candidate-sources)
- <a id="suite-profiles" />[Suite profiles](release-validation/package-acceptance.md#suite-profiles)
- <a id="legacy-compatibility-windows" />[Legacy compatibility windows](release-validation/package-acceptance.md#legacy-compatibility-windows)
- <a id="examples" />[Examples](release-validation/package-acceptance.md#examples)
- <a id="install-smoke" />[Install smoke](release-validation/install-smoke-and-docker-e2e.md#install-smoke)
- <a id="local-docker-e2e" />[Local Docker E2E](release-validation/install-smoke-and-docker-e2e.md#local-docker-e2e)
- <a id="tunables" />[Tunables](release-validation/install-smoke-and-docker-e2e.md#tunables)
- <a id="reusable-live/e2e-workflow" /><a id="reusable-live%2Fe2e-workflow" />[Repository E2E jobs](release-validation/install-smoke-and-docker-e2e.md#repository-e2e-jobs)
- <a id="docker-candidate-preparation" />[Docker candidate preparation](release-validation/install-smoke-and-docker-e2e.md#docker-candidate-preparation)
- <a id="release-path-chunks" />[Release-path chunks](release-validation/install-smoke-and-docker-e2e.md#release-path-chunks)
- <a id="plugin-prerelease" />[Plugin Prerelease](release-validation/plugin-prerelease.md#plugin-prerelease)

## Related

- [Install overview](https://docs.openclaw.ai/install)
- [Release channels](https://docs.openclaw.ai/install/development-channels)
