---
doc-schema-version: 1
summary: "Index of the Full Release Validation reference, one page per reader job"
title: "Full release validation"
read_when:
  - Running or rerunning Full Release Validation
  - Comparing stable and full release validation profiles
  - Debugging release validation stage failures
---

`Full Release Validation` is the release product-validation umbrella. Most work
happens in child workflows so a failed box can be rerun without restarting the
whole release.

Test failures remain failures. Full Release Validation never automatically reruns
failed or timed out jobs. Diagnose the original failure before using an explicit
operator recovery command. Trusted release tooling computes FRV's aggregate
verdict using its [checked-in waiver policy](full-release-validation/evidence.md#release-tooling-waivers).
Publication requires FRV to conclude **success**; failed tests and waiver reasons
remain visible in its evidence.

This page is an index. The reference is documented on seven pages, one per
reader job. Open the page that matches your task and complete that validation
pass there.

For a frozen target, declare exact test omissions in the initial request; see
[exact frozen-target test omissions](full-release-validation/dispatch.md#exact-frozen-target-test-omissions).
The Node and extension inputs validate the selected inventory and remain bound
to the immutable coverage identity.

| Page                                                                                                | Read it when                                                                                       |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [Dispatch a validation run](full-release-validation/dispatch.md)                            | Starting a run: Code SHA, Tooling SHA, helper inputs, and the immutable execution plan.            |
| [Continue a failed validation](full-release-validation/continuation.md)                     | Rerunning one job or failed children on an existing parent, and the post-merge continuation proof. |
| [Extended-stable and changelog-only validation](full-release-validation/extended-stable.md) | Extended-stable dispatch, changelog-only reuse, and coverage policies.                             |
| [Top-level stages](full-release-validation/stages.md)                                       | The umbrella stage matrix, evidence reuse, artifact producers, and decision states.                |
| [Release checks stages](full-release-validation/release-checks.md)                          | The `OpenClaw Release Checks` stage matrix and the Docker release-path chunks.                     |
| [Release profiles and focused reruns](full-release-validation/profiles.md)                  | Comparing profile coverage and picking a focused `rerun_group` or suite filter.                    |
| [Evidence to keep](full-release-validation/evidence.md)                                     | Recording evidence, checked-in release-tooling waivers, and the backing workflow files.            |

## Where each section moved

Every section heading from the previous single-page version keeps its anchor
here, so an existing link such as
`/reference/full-release-validation#post-merge-continuation-proof` still
resolves. Each entry points at the page that now holds the content.

- <a id="continue-failed-child-jobs" />[Continue failed child jobs](full-release-validation/continuation.md#continue-failed-child-jobs)
- <a id="post-merge-continuation-proof" />[Post-merge continuation proof](full-release-validation/continuation.md#post-merge-continuation-proof)
- <a id="extended-stable-validation" />[Extended-stable validation](full-release-validation/extended-stable.md#extended-stable-validation)
- <a id="top-level-stages" />[Top-level stages](full-release-validation/stages.md#top-level-stages)
- <a id="release-checks-stages" />[Release checks stages](full-release-validation/release-checks.md#release-checks-stages)
- <a id="docker-release-path-chunks" />[Docker release-path chunks](full-release-validation/release-checks.md#docker-release-path-chunks)
- <a id="release-profiles" />[Release profiles](full-release-validation/profiles.md#release-profiles)
- <a id="full-only-additions" />[Full-only additions](full-release-validation/profiles.md#full-only-additions)
- <a id="focused-reruns" />[Focused reruns](full-release-validation/profiles.md#focused-reruns)
- <a id="evidence-to-keep" />[Evidence to keep](full-release-validation/evidence.md#evidence-to-keep)
- <a id="workflow-files" />[Workflow files](full-release-validation/evidence.md#workflow-files)

## Related

- [Releasing](RELEASING.md)
- [Release validation workflows](https://docs.openclaw.ai/ci/release-validation)
- [Release performance sweep](release-performance-sweep.md)
