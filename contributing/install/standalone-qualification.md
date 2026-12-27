# Qualify a standalone build before packaging

For maintainers. The user guide is [Standalone builds](https://docs.openclaw.ai/install/standalone).

CI covers the builder's inexpensive pure contracts: worker discovery, manifest
shape, and code generation. Full standalone compilation and runtime campaigns
are manual because their resource cost is too high for routine PR checks.

For each production-pinned JIT and bytecode artifact:

1. Record compiler revision and checksum, OpenClaw commit, output sizes and
   hashes, and the mode-specific signing entitlements.
2. Use isolated HOME, configuration, state, workspace, and temporary directories.
   Pass the same explicit `--profile <isolated-name>` on every CLI launch,
   including version/help, Doctor, Gateway commands, and agent turns. Keep normal
   startup respawn and compile-cache behavior enabled.
   Reserve ports `19995` and `19996`; refuse to run if another process owns them.
   Sandbox Doctor so it cannot inspect or mutate the operator's live state or
   services.
3. Run one strict trace campaign and at least four functional campaigns per
   mode. Exercise version/help, config set/get/validate, Doctor, Gateway
   readiness, agent turns, and Gateway stop/restart. Exercise the running
   Gateway's restart request through its current supervisor and verify the
   replacement with health and another agent turn. For an external supervisor,
   consume the exact-PID restart handoff before starting the replacement.
   The trace must observe every JavaScript VM and worker, reconcile worker
   creation receipts, and find no disk JavaScript reads, resolutions, or cache
   entries on the exercised paths.
   Include a real Codex-backed reply and a tool-using turn. Verify the tool's
   result and observe the native hook child running `<executable> hooks relay`
   without a loose entry script. Reuse native Codex login with
   `appServer.homeScope: "user"`; keep OpenClaw state isolated and do not copy
   credentials into the artifact or test state.
4. Run the signed functional campaign with only the declared entitlements.
   Remove each declared entitlement in a separate negative control and record
   the concrete failure that makes it necessary. Drop entitlements with no
   demonstrated requirement. Audit crashes by PID, launch window, executable
   path, and Mach-O UUID, including a delayed audit after the campaign.
5. Report three-run medians for elapsed seconds, retired instructions, and RSS
   for CLI operations, Gateway readiness, and agent turns. Separate peak CLI RSS
   from settled Gateway RSS and identify which processes each counter covers.
   Measure fresh-copy first launch separately with `cp -X`; exclude trace runs
   from performance medians.

Keep the commands, traces, manifests, signed-artifact identity, negative
controls, and results with the qualification report. A different compiler,
target, compilation mode, or native dependency set requires new evidence.

## Sandboxed Doctor on macOS

SQLite snapshot workers use an authenticated local broker at
`<TMPDIR>/oc-br-*/resource.sock`. The shared snapshot owner uses this broker to
retain native cleanup custody independently of the staging worker. Loose and
standalone runtimes take the same path; embedded worker substitution does not
introduce this socket. A sandbox's `(deny network*)` also denies Unix-domain IPC,
even when file writes at the socket's path are allowed.

After the network denial, allow only bind and connect within the isolated root:

```scheme
(allow network-bind
  (local unix-socket (subpath (param "ISOLATED_ROOT"))))
(allow network-outbound
  (remote unix-socket (subpath (param "ISOLATED_ROOT"))))
```

Keep IP networking, the operator's home, Keychain, launchctl, and host SQLite
libraries denied. Neither operation contacts an IP network service. Bun
standalone cleanup reads process-group membership through macOS `libproc` without
executing `/bin/ps`; no process-exec allowance for `ps` is needed.

Doctor reports `SQLite (doctor process): <path> (<version>, extension loading enabled)`
in its **Database engines** diagnostic, including for isolated profiles and
host-managed installs. Packaging checks should assert that the path points to the
artifact's `runtime/lib/libsqlite3.dylib`. This diagnostic describes the library
selected by the Doctor process; it does not require host-service inspection.

Use a short, canonical temporary root: Darwin limits Unix socket paths to 103
bytes. The broker's fallback for longer paths is outside the isolated root and
should remain denied by the verifier.

The manual proof script clones the complete artifact into a fresh root and runs
version, Gateway help, and Doctor with `--profile standalone-verify` and a
60-second deadline. It keeps startup respawn enabled, so the checks also cover
profile arguments crossing a compiled CLI relaunch:

```bash
node scripts/verify-standalone-doctor.mjs ./standalone-jit
node scripts/verify-standalone-doctor.mjs ./standalone-jit --deny-local-ipc
```

The second command intentionally denies the broker socket and requires Doctor
to exit with an error, without reporting completion or hanging. Run both commands
for the signed JIT and bytecode artifacts.
