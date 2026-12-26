# Release Handoff

Use this compact record to start or resume one release session. Replace every
placeholder with current live state. Omit completed detail that is already
captured by a durable run or artifact URL.

## Goal

Ship `<version>` on `<channel>` and stop when `<terminal success criteria>`.
After compaction or resume, replace this section with the latest explicit
operator steering. Do not preserve superseded scope.

## Ownership and authority

- owner session: `<current owner and predecessor, if taking over>`
- manager session: `<coordinator or none>`
- release kind and base: `<patch | feature; exact baseline tag/branch/SHA>`
- version decision: `<explicit version | approved resolved version>`
- preparation/backport authority: `<instruction and approved set or selection scope>`
- publication authority: `<held | beta management default | explicit approval; source and scope>`
- channel/contact restrictions: `<none | exact operator restriction and affected operations>`
- approved gate exceptions: `<none | pinned P policy grant, version/job/attempt scope; failed or not-run disposition>`
- intake: `<open | frozen; pending approved changes or next-release queue>`
- handoff: `<predecessor stopped writing; successor acknowledgement or pending>`
- next checkpoint: `<candidate approval | publication | recovery | closeout>`

## Immutable state

- track: `<regular beta/stable | extended-stable>`
- branch: `<release/YYYY.M.PATCH exactly, no -cutN | extended-stable/YYYY.M.33>`
- cut SHA: `<full sha>`
- cut time: `<UTC timestamp>`
- Code SHA: `<regular release full sha | not applicable>`
- integrated prepush: `<passing Code SHA + pinned comparison base | pending>`
- Candidate C: `<exact qualification target sha>`
- Qualification Q: `<C by default | assessed executable Q | authorized Q-ledger-only descendant | original historical Q>`
- Admission/verifier/publisher P: `<independent trusted full sha and ref>`
- Qualification admission: `<P run/attempt and immutable descriptor | historical route>`
- Retained request: `<private request path; original semantics preserved>`
- Release SHA: `<same as Code SHA | notes-only descendant | exact extended-stable branch tip>`
- tag: `v<version>`
- main closeout SHA: `<exact merged closeout commit | pending>`
- main closeout version: `<package.json version at that exact commit | pending>`
- validation workflow ref: `<release-ci ref | canonical branch>`
- publication tooling ref: `<release-publish/tooling-sha12-epoch | track-specific ref>`
- tooling tag: `<tag verified via gh api git/ref/tags | created by hand after ruleset warning>`
- publication selection: `<normal/prepared route, npm dist-tag, package roster>`
- publication inventory: `<exact surfaces>`
- already-published plugin skips: `<none or package@version with metadata-only delta>`
- approved backports: `<none or exact PRs/commits>`
- cherry-picked blockers: `<none or commit / PR / reason per entry; re-cut only on Peter's request>`
- approved main changes: `<none or exact blocker>`
- admitted release blockers: `<confirmed product/package/provenance/security blockers only>`
- frozen-target compatibility repairs: `<none or exact PRs/invariants>`

## Active evidence

- Full Release Validation parent: `<run id / attempt / URL or none>`
- applied release-tooling waivers: `<none | pinned Q ledger and evaluator P, exact version/role/job and reason; original receipt/run/attempt and raw failure retained>`
- npm preflight: `<run id / URL or none>`
- qualified npm/OCI descriptors: `<exact producer run/attempt and artifact identities>`
- candidate acceptance: `<green untagged-SHA evidence | pending>`
- Plugin NPM Release: `<run id / URL or none>`
- publish parent: `<run id / URL or none>`
- publish parent dispatch count + failure classes: `<n dispatches; per run: stale child / approval / completion verify / ...>`
- children approved (ids): `<npm child run ids approved via pending_deployments; ClawHub never manual>`
- beta sync run: `<openclaw-npm-dist-tags sync_beta_to_stable run id or pending>`
- Docker release/repair: `<run ids / tag / aliases or none>`
- GitHub Release: `<public URL / non-Latest readback or none>`
- GitHub release flipped at: `<UTC timestamp | by parent | by hand>`
- macOS preflight/publish run ids: `<preflight run/attempt, publish run/attempt, appcast PR or none>`
- immutable successful children: `<run ids / artifacts or none>`
- registry/provenance readback: `<artifact or command result>`

## Backport tracking

When backports are in scope, include the ledger release ID, assessed head SHA,
and a link to scan/selection evidence. Note not-selected fixes with their reasons
and any updates still to sync. If using local evidence because access is unavailable,
link it and state why; an unavailable ledger is not a publication blocker.

## Publication surfaces

Before reporting closeout or writing the retrospective, reconcile these rows
against the release scope. Omit surfaces that do not apply to the track:
extended-stable carries non-Latest GitHub Release evidence but does not inherit
ClawHub or native apps. Stable/full includes macOS by default. If the operator
excludes a surface, keep its row and cite the operator decision.

Record each selected surface's exact run/attempt or immutable receipt. Without
either, mark it **not started** or **evidence missing**, not skipped. Give each
open row an owner and next check. Report the gap without delaying independent
work or calling the affected surface complete.

| Surface                   | Evidence and state                                                       | Next action or blocker |
| ------------------------- | ------------------------------------------------------------------------ | ---------------------- |
| Core and plugin npm       | `<version, selectors, parent/child receipts>`                            | `<action>`             |
| Docker                    | `<digests, aliases, run/attempt>`                                        | `<action>`             |
| ClawHub                   | `<child and postpublish verification receipts>`                          | `<action>`             |
| GitHub Release / Latest   | `<release URL, draft/prerelease/latest readback>`                        | `<action>`             |
| macOS                     | `<handoff, validation, notarized preflight, promotion run/attempts>`     | `<action>`             |
| Stable appcast            | `<signed artifact, main commit/PR, public feed readback>`                | `<action>`             |
| Linux                     | `<run/attempt, signed assets, public download readback>`                 | `<action>`             |
| Windows / Microsoft Store | `<MSIX run/attempt, submission ID, Store status>`                        | `<action>`             |
| Website                   | `<deployment run/attempt, live version and download links>`              | `<action>`             |
| Other selected apps       | `<platform, exact source, publication proof>`                            | `<action>`             |
| Stable main closeout      | `<PR, shipped metadata, immutable closeout manifest>`                    | `<action>`             |
| Approved docs publication | `<source PR/merge SHA, ordered sources and digest, verified deployment>` | `<action>`             |
| Post-docs release body    | `<approved bundle, release ID, fresh body read and verified update>`     | `<action>`             |

A successful publish parent does not complete detached ClawHub verification or
macOS. ClawHub starts at its existing dispatch point and never blocks core,
GitHub finalization, main closeout, or the retrospective PR. Give pending or
failed ClawHub work an owner and next action, without calling it complete.
Preserve their exact identities and advance ready independent work while
another surface waits. Staging is not public ClawHub byte verification; npm
`latest` is not GitHub Latest verification. Use the owning platform/recovery
reference for commands rather than redispatching the release parent.

## Phase

- conceptual phase: `<beta-publish | postpublish-confidence | stable-publish>`
- current input mapping: `<beta + no soak (cannot qualify stable) | published package + soak/focused groups | explicit stable/full>`
- completed: `<phases that stay complete>`
- current: `<one phase>`
- next action: `<one concrete action>`
- roles: `<one operator | one transition watcher | zero or one current-failure investigator>`
- retry budget: `<declared automatic wave used: n/1 | diagnosis/fix/narrow retry, then reassess>`
- wall-clock objectives: `<seal by cut time + 20m, publish by + 1h | actual elapsed h:mm | blockers and next action>`

## Failure policy

- confirmed product defect that a required lane blocks on (update/install
  path, publish bytes, or another required gate proven by diagnosis): fix the
  release branch, freeze a new Code SHA, and invalidate downstream product
  evidence
- selected test failure: record the lead's real-blocker-or-flake decision and
  its evidence. An untouched test or passing replay alone does not prove a
  flake or a fix. A flake gets at most two recorded reruns on the same Release
  SHA and a fix-in-parallel issue or PR on `main`; never re-cut for it. A deliberate
  [Q-owned grant](../../../../contributing/reference/full-release-validation/evidence.md#release-tooling-waivers)
  requires a new pinned Q request/admission and successful FRV validation, with C
  unchanged and eligible raw receipts reevaluated under Q’s grants
- regular changelog-only failure before tagging: change the selected release entry and only
  its permitted record/index paths, freeze a new Release SHA, and reuse green
  Code SHA evidence after `split-changelog-release-v1` delta proof
- source fix after tagging: use a new version unless the release owner authorizes
  a tag change under the [release policy](../../../../contributing/reference/RELEASING.md#version-naming);
  never rerun fresh candidate acceptance against the superseded tag target
- extended-stable branch change: apply approved backports and release metadata
  directly to the canonical branch, not through a release-branch PR. New fixes
  follow [backports and new fixes](../SKILL.md#backports-and-new-fixes), with
  urgent release-first forward-ports owned in the handoff. Record the
  source/invariant and replace all exact-head evidence
- qualification harness/contract failure: preserve C for a tooling-only repair,
  select an exact reviewed exact Q through a new admitted request and
  successful parent, and replace affected evidence; never retarget the old
  request, relabel the failed FRV, or silently substitute moving-main checks
- P-only admission/verifier/publisher failure: keep C/Q and original artifacts,
  repair independent trusted P only when needed, and record invalidated evidence
- infrastructure/credential failure: keep C/Q/P and repair the external
  prerequisite
- wrapper/monitor failure: record parent and child conclusions separately;
  parent cancellation leaves adopted children running until the operator
  cancels them explicitly
- postpublish-confidence failure: do not retroactively unpublish the beta;
  admit a confirmed product fix to the next beta
- external approval or permission blocker: pause that surface with the exact
  job, URL, enforced rule, and required owner action; continue independent
  authorized work. Do not invent another consent step for an approved release.

Do not scan moving `main`, add optional backports, dispatch a replacement
validation parent, automatically rerun `all`, or repeat completed phases unless
a named invalidating event requires it. Narrow evidence informs the release
decision but is not publish authorization by itself.

## Stop conditions

- success: `<exact published and verified state>`
- blocked: `<one precise external action that only the operator can complete>`
