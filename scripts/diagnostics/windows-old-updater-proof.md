# Task-owned native Windows upgrade qualification

Validation-only controller, not product code. Explicit task scope on 2026-12-10
selects one self-built native package instead of Package Acceptance admission.
Package-size and installed-entry budgets are excluded only from this proof route;
no repository-wide budget or maintained producer guard changes.

Dispatch this workflow with exact controller, product head and product tree.
The build job verifies clean source before and after build/pack, builds once in
its own profile through the existing Windows installer, and uploads the immutable
tarball with commit/tree/build ID/SHA-256. Three independent Windows jobs consume
the same authenticated artifact and compare installed bytes and serving build.
Latest stable was verified from https://registry.npmjs.org/openclaw/latest and its
archive on 2026-12-10: 2026.12.7. The fixture checks the tag again at execution.

Retain the prepared fixture's real old shim and prefix ownership, unchanged old
driver, native task/listener, authenticated RPC, preserved session/config/workspace,
immediate successful update before any standalone repair, and 360-second Doctor.
The oldest task is explicitly converted to S4U before the update with its original
action preserved. This is specimen preparation, never post-failure rescue.
Normal plugin maintenance and shutdown lease behavior remain unchanged.

Each job uses the maintained fresh-native isolation check and credential-free
product environment. Build and proof profiles are separate. Jobs have 75-minute
caps, upgrade has its original 60-minute step cap, no keepalive. Terminal cleanup
runs before artifact upload; emergency cleanup preserves the failing outcome.

For a harness-only repair, reuse the existing candidate with `reuse_package`
containing its observed sourceSha, sourceTree, controller, runId, runAttempt,
jobId, artifactId, artifactDigest and packageSha256. The qualification job checks
the successful native build job and the exact artifact metadata before any
Windows cell is allocated. A failed consumer run stays failed; no overall
Package Acceptance or workflow success is manufactured. Candidate bytes, source
and build identity are checked again after download.

Every installed CLI invocation passes the supported `--profile` flag explicitly.
The historical root CLI only projects canonical state/config paths from that flag,
not from `OPENCLAW_PROFILE` alone. The fixture requires the config file at the
selected profile and tracks the initially absent default profile in cleanup too.
Only shared supported seed fields are used; no retired heartbeat setting is added.

The config display intentionally redacts the token. Preservation checks compare
the selected owned config file's token, while authenticated RPC and readiness
checks prove the running service still accepts it. The 9.x task preparation uses
the released `gateway stop --force` confirmation only on the fixture-created
service before S4U registration and before any update; it is never a rescue.

After product-branch main integration, dispatch with `run_root_refresh=true` to
also run the accepted eight-outcome Doctor root-refresh scenario from the same
self-built tarball. It performs no second package build. Boot updater observation
starts during gateway installation and has a bounded terminal wait; normal boot
maintenance remains enabled. The Doctor deadline is at most 360 seconds. Root
cleanup preserves logs first and then removes the owned tasks, profiles, prefixes,
source checkout and private runtime before artifact upload.
