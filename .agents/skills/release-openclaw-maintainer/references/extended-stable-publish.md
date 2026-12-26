# Extended-stable publication

When asked to create the initial `.33` extended-stable line or a later
maintenance patch, read
`backport-discovery.md` and
`extended-stable-backports.md` and follow both before version, tag,
or publication work. Treat backport discovery and preparation as an ability of
this release skill, not as a separate release workflow.

The backport flow covers mainline inventory, private-security reconciliation,
approval, individual direct backports, and proof handoff. After the canonical
branch contains the approved commits, use the shared
release pipeline with the extended-stable track inputs below.

Extended-stable requires a visible **SDK/config backport warning** whenever a
candidate changes the public plugin SDK or a config/default/schema/migration
surface. Prefer an adaptation that uses the SDK and configuration already
shipped on that line. If a contract change remains necessary, record its
published impact and the release agent's decision in the release ledger.
Read `extended-stable-backports.md`; a clean cherry-pick, green
release checks, or a regenerated baseline does not by itself explain the
maintenance risk.

Use this path only for a `.33+` Gateway distribution from the trailing
completed month: the `openclaw` npm package, official npm plugins,
and matching Docker Gateway images. Use
`scripts/openclaw-npm-extended-stable-release.mjs` and the release workflows
at Q=C by default for qualification; an explicit reviewed exact Q may
be admitted against unchanged C. Independently trusted P owns admission,
verification, and publication. Missing Q contracts need a deliberate Q repair
or candidate backport, never a moving-main fallback.

1. On `extended-stable/YYYY.M.33`, verify the root and every publishable official
   plugin have the intended version. Generate and commit the complete
   `CHANGELOG/YYYY.M.P.md` entry with `### Highlights`, `### Changes`, and
   `### Fixes`. Carry the full current-main Docker
   release-channel unit: workflow, promoter, policy, shared classifier, tests,
   and workflow validation. Run focused checks and freeze the untagged tip SHA.
2. Keep the frozen SHA and canonical branch as the validation target; Full
   Release Validation derives `npm_dist_tag=extended-stable` from the version.
3. Run complete Full Release Validation against the canonical branch with
   `release_profile=stable`; save its run ID and successful `run_attempt`.
   Use the canonical helper's admitted `release-ci/*` producer at the exact Q,
   after independent P admission. Preserve its target, coverage, and descriptor. Direct branch/main
   producers do not satisfy protected-tag shared publication. Current manifests
   include qualified npm and prepared Docker artifacts; use that same run ID
   and attempt for npm preflight publication evidence. Also run the supplemental
   trusted-main preflight described in `release-openclaw-ci`; that validation-only
   run does not replace the integrated publication artifact. Any candidate
   branch change invalidates both gates.
4. Require the tip still equals the frozen SHA and run
   `node scripts/check-release-notes-range.mts <tag> <frozen-sha> openclaw/openclaw`
   before creating signed `vYYYY.M.P`.
   After tagging, source changes need a new patch unless the release owner authorizes
   a tag change under the [release policy](../../../../contributing/reference/RELEASING.md#version-naming).
5. Require the saved validation run to be complete and successful, bind its
   manifest target SHA and attempt to the tag, and require the canonical
   `release-ci/<sha12>-<epoch>` producer with trusted tooling identity. Reject
   direct canonical-branch/main producers and narrow reruns.
6. With publication/tag-push authority, create and push a protected lightweight
   `release-publish/<tooling-sha12>-<epoch>` tag at the frozen trusted-main
   P SHA (not Q): `git tag "$PUBLISH_REF" "$TOOLING_SHA"`, then
   `git push origin "refs/tags/$PUBLISH_REF"`. Set `PUBLISH_REF` to the chosen
   protected tag name before running these commands. Dispatch
   `OpenClaw Release Publish` with `--ref` set to that tooling tag, the product
   release tag as `tag`, `npm_dist_tag=extended-stable`,
   `publish_openclaw_npm=true`, the saved
   preflight and Full Release Validation run IDs, and the saved validation run
   attempt. The parent derives `release_candidate_branch`, creates the draft,
   successfully publishes every selected official npm plugin before core under
   `extended-stable`, attaches release evidence, skips ClawHub/native publication,
   publishes Docker, and finalizes the release with `latest=false`.
7. If core npm already published, resume the parent from the same protected
   tooling tag with `openclaw_npm_resume_run_id` bound to the successful original core publish.
   It verifies the registry tarball against preflight before resuming evidence,
   Docker, and finalization. Docker-only recovery may dispatch from `main` with
   `publish_openclaw_npm=false` and `publish_docker_only=true`; that path does
   not attach evidence or finalize the release.
8. Keep separate clean checkouts for trusted current-main tooling and the exact
   frozen release source. Install the trusted tooling checkout with
   `pnpm install --frozen-lockfile`, then run its verifier with the frozen
   release checkout as the working directory. Use a disposable release
   worktree with no existing `node_modules`, then expose only the trusted
   tooling install through the same link used by the publication workflow:

   ```bash
   VERSION=YYYY.M.P
   TOOLING_ROOT=/absolute/path/to/clean-current-main
   RELEASE_ROOT=/absolute/path/to/frozen-release-source
   test "$(node -e 'console.log(require(process.argv[1]).version)' "$RELEASE_ROOT/package.json")" = "$VERSION"
   test ! -e "$RELEASE_ROOT/node_modules"
   ln -s "$TOOLING_ROOT/node_modules" "$RELEASE_ROOT/node_modules"
   (
     cd "$RELEASE_ROOT"
     node --import tsx "$TOOLING_ROOT/scripts/openclaw-npm-postpublish-verify.ts" "$VERSION"
   )
   ```

   The script, external dependencies, and TypeScript loader come from trusted
   current main. The frozen `cwd` supplies its immutable source manifests and
   workspace path aliases, matching the release workflow's `.release-harness`
   layout. A different source version must fail closed. Verify package
   signatures, source commits, inventories, exact versions, and selectors.
   To promote an already-published core version to `extended-stable`, use
   `promote_extended_stable` in the `openclaw/releases` dist-tag workflow
   from that repository's `main`. Follow
   [registry selector recovery](publication-recovery.md#registry-selectors),
   not the publication/resume path. The target must be a final extended-stable
   version with patch `33` or higher and no suffix; fixes increment the patch.
   Stable/beta promotion and sync reject that
   patch range. The same action can select an older extended-stable version
   for rollback. Repair other selectors separately with
   approved credential-isolated tooling. Never republish a version.

9. Require `Docker Release` to verify default, slim, browser, and architecture
   images in GHCR and Docker Hub, including attestations and platform versions.
   It must advance only
   `extended-stable`, `extended-stable-slim`, and `extended-stable-browser` by
   digest and refuse automatic rollback. For alias repair, dispatch the
   approval-gated `docker-channel-promote.yml` from current `main` with the exact
   tag; never rebuild or move the release tag.
10. Verify the non-Latest GitHub Release and its dependency, validation, and
    postpublish evidence. Do not publish macOS, Windows, mobile, website,
    ClawHub, regular npm `latest`, or private dist-tag artifacts from this path.
11. Open the required [retrospective](retrospective.md) PR.

## Trusted-main npm recovery

Use this route when the frozen candidate's publishing tooling is the failure,
for example an obsolete check rejecting validated dependency pins because npm
`latest` advanced. Keep the candidate and its successful qualification unchanged.
A product defect, known vulnerable dependency, or changed candidate needs its
own repair and fresh qualification; workflow recovery does not waive those gates.

Use this lower-level route only for an approved workflow recovery, not normal
shared publication. It does not itself attach evidence or finalize the GitHub
Release. Retain both child identities and their evidence for approved closeout;
an independently dispatched recovery run is not automatically interchangeable with the
protected parent's core-resume receipt.

Mint or reuse a protected `release-publish/<tooling-sha12>-<epoch>` tag at the
frozen trusted-main Tooling SHA as above. In `gh workflow run`, `--ref` selects
that publishing **tooling** tag.
The plugin input `-f ref=<release-sha>` selects the exact **package source**;
never replace it with `main`, a branch name, or the tooling SHA.

After the publication prerequisites above pass, dispatch:

```bash
gh workflow run plugin-npm-release.yml --repo openclaw/openclaw \
  --ref release-publish/<tooling-sha12>-<epoch> \
  -f publish_scope=all-publishable \
  -f ref=<exact-40-character-release-sha> \
  -f npm_dist_tag=extended-stable \
  -f release_candidate_branch=extended-stable/YYYY.M.33
```

Leave `plugins` empty and `preflight_only=false` (the default). A successful
artifact or trusted-publisher preflight is not a successful publication run.
The source must still equal the canonical `extended-stable/YYYY.M.33` tip;
the workflow rechecks that tip immediately before each OIDC npm publish after
the environment approval. Branch movement requires reassessing the candidate
and replacing its qualification, not substituting a new SHA into old evidence.
Keep the original tag for recovery; after publication, source changes need a new patch.

Save the successful plugin publication run ID after exact-version and selector
readback. Dispatch `openclaw-npm-release.yml` with the same `--ref release-publish/...` and the existing
core recovery inputs:

- `tag=vYYYY.M.P`, `preflight_only=false`, and `npm_dist_tag=extended-stable`.
- `release_candidate_branch=extended-stable/YYYY.M.33`, including for patches
  above `.33`; this is a core input, not a plugin input.
- `plugin_npm_run_id=<successful-plugin-publication-run-id>` from this recovery.
- Preserve `preflight_run_id`, `full_release_validation_run_id`, and
  `full_release_validation_run_attempt` for the unchanged candidate. For an
  FRV-qualified candidate, both run-ID inputs are the **FRV parent run ID**;
  never use the `artifact:npm` child run ID. The attempt is the exact
  successful FRV parent attempt. Current qualified manifests supply these
  values from the same successful validation.

Core verifies the plugin workflow's identity, trusted-main ancestry, and exact
candidate binding. Record both workflows' actual tooling SHAs and run IDs in
the release handoff. Each direct human dispatch requires its `npm-release`
approval job before publishing in `npm-publish`. Immutable artifact checks
still apply; extended-stable token bootstrap is prohibited. Core child success
confirms publication, not registry convergence. The shared parent owns readback
and reporting for every npm channel; for this standalone recovery, complete the
trusted postpublish verifier in step 8 above and confirm that both the exact
version and `openclaw@extended-stable` resolve to the candidate before closeout.
Reuse already-published versions and verified bytes. If only core failed, retain
the successful plugin run instead of dispatching plugin publication again.
