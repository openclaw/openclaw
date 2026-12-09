# Native Windows old-updater diagnostic

This is a CI-only fixture. Keep it on the diagnostic/controller branch; do not
include it in the product PR. It adds an opt-in mode to
`.github/workflows/windows-testbox-probe.yml`, not a scheduled workflow.

## Dispatch only after package qualification finishes

Use a successful, completed **Package Acceptance** run for the exact final
product head, built with `source=ref`, `package_ref=<final-product-SHA>`, and the
`published-upgrade-survivor` lane. Reuse that run's existing package artifact;
do not rebuild in the Windows cells.

Dispatch the Windows workflow from the committed controller revision with:

- `target_ref`: exact controller SHA, identical to the workflow revision.
- `native_upgrade_head`: exact final product SHA, **not** the controller SHA.
- `installed_startup_package`: the existing single-package JSON binding with
  `runId`, `runAttempt`, `artifactId`, `sourceSha`, `workflowSha`,
  `packageSha256`, and `artifactDigest`.
- `startup_node_version=24.22.1`.
- `runner_label=windows-2025`.
- `skip_defender_exclusions=true`.
- `keepalive_minutes=0`.
- Leave `run_windows_ci`, `installed_repair_worker`,
  `run_private_node_provisioning`, all WSL switches and CPU diagnostics false;
  leave `windows_ci_replay` empty.

Copy the binding fields from the actual successful producer run, its artifact
API receipt and canonical `package-candidate.json`. There are deliberately no
placeholder IDs or fabricated digests in this fixture. The existing workflow
validator authenticates the producer attempt, workflow SHA, conclusion, artifact
name, run ownership and digest; the canonical importer then checks tarball bytes,
package metadata and source commit. Every cell consumes this same binding.

No Windows runner should be allocated while waiting for package qualification.
The workflow never waits for another run to finish: incomplete qualification
fails its input gate.

## Cells and outcomes

Three independent fresh GitHub-hosted Windows Server 2025 jobs run in parallel:
`2026.9.37`, `2026.10.35`, and `2026.12.5`. Registry metadata, tarball SHA-256
and SHA-512, commit and build ID were inspected when preparing the pins. Every
run rechecks the exact registry versions and `latest=2026.12.5`; if stable has
moved, review the matrix rather than silently calling the pinned version latest.

Each job preserves the maintained native-runner isolation gate and strips its
product subprocess environment to the existing credential-free Windows allowlist.
Private Node 24.22.1 is installed through `install.ps1 -NodeOnly`, which does not
install OpenClaw or invoke Doctor. Preparation uses a build profile distinct from
the proof profile; no source build or candidate CLI touches the latter.

The baseline is installed into an independent npm prefix. Its real
`prefix/openclaw.cmd`, matching `npm_config_prefix`, PATH selection and
`npm root -g` are required. The maintained survivor payload verifier compares the
complete installed application payload with the frozen archive. The released
2026.9.37 installer generates an InteractiveToken task. For that baseline only,
the fixture first uses baseline `gateway stop`, registers the same native task
as S4U through Task Scheduler COM, and requires its original action to be unchanged.
This is explicit pre-upgrade specimen preparation, not a claim that the old
installer creates S4U itself. No published CLI/package bytes are modified.
The task must then be enabled/running, own the listener and serve authenticated
exact baseline RPC before the update.

Seed creation uses baseline `config patch`, `sessions.create`, `chat.inject`
and `agents.files.set`; no model/provider, external message or cron is needed.
The seed is a token-auth local configuration, one idle durable session/transcript
and a workspace USER.md marker. Normal boot plugin maintenance remains enabled.

The unmodified baseline CLI runs exactly:

```text
update --channel stable --tag <verified-final-tarball> --yes --json
```

Before any standalone repair, the fixture requires exit zero, a terminal
`succeeded` run (either supported CLI JSON envelope), recorded core readiness,
full candidate payload identity, authenticated candidate build ID, a new owned
listener PID, enabled/running S4U task, HTTP health/readiness and unchanged seed.
It accepts the maintained resident-launcher package-manifest normalization only
for the owned resident release path. It does not require the service to keep its
old direct-entry layout.

Only after all upgrade assertions pass does the proven candidate entry execute
`doctor --fix --non-interactive`, bounded to **360 seconds**, followed by the
same health, payload and data checks. No restart, reinstall, lease deletion or
standalone Doctor can rescue a failed upgrade. Shutdown-lease failures remain
failures, not fixture repair opportunities.

## Budgets, evidence and cleanup

The existing 75-minute job ceiling is unchanged. The native step has 60 minutes;
its 58-minute cumulative admission bound reserves cleanup time. Individual phase
bounds are: private Node 300s, baseline install 900s, baseline readiness 180s,
published updater 1800s, candidate Doctor 360s; ordinary commands are 180s or less.
There is no keepalive, enlarged job budget or background automation.

Each terminal path captures logs, task XML, launcher/trial observations, native
process/listener facts, full payload receipts, seed readbacks and assertion
results before stopping/deleting its task, killing owned processes, and removing
owned proof/build profiles and runtime root. Cleanup is checked independently;
incomplete cleanup cannot produce a passing result. Native resources are released
before the always-upload artifact step. An always-run cleanup-only invocation
uses the retained ownership receipt if the native step is interrupted; it never
changes a failed product result into success.

Evidence artifacts are named
`windows-old-updater-<baseline>-<run-id>-<attempt>`. Inspect `result.json`,
`upgrade-passed-before-doctor.json`, `assertions.json`, `cleanup.json` and
per-command outputs. Missing native execution is **unproven**, even when static
validation passes. This fixture preparation does not dispatch a workflow or
allocate a test box.
