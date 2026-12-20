---
summary: "Symptoms and fixes for profile advertisement, authorization, bootstrap, enrollment, and teardown"
title: "Cloud worker troubleshooting"
doc-schema-version: 1
read_when: "A cloud dispatch, move, stop, or publication failed and you need the matching fix."
---

Find the symptom or error text below, then apply the matching fix. Most failures start with two read-only checks: `openclaw gateway call environments.list --params '{}'` for environment errors, and `sessions.describe` for a failed placement's `recoveryError` and `terminalReason`.

Do not edit the state database to bypass a recovery block, and do not bypass certificate or checksum verification.

## Troubleshooting

### Profiles and permissions

- **No cloud profile is advertised** — if `environments.list` returns no `profiles`, ask an administrator to validate `cloudWorkers.profiles` and inspect the provider plugin. Configuration changes reload without a restart. With `gateway.reload.mode: "off"`, Gateway config writes such as Control UI saves restart the Gateway, and direct file edits wait for `openclaw gateway restart`.
- **Cloud destinations are hidden or an RPC is denied** — check the required authority:

  | Action                                                                                                                                                                                                                        | Authority                                                                                                           |
  | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
  | Discover profiles                                                                                                                                                                                                             | `operator.read`                                                                                                     |
  | Dispatch or move to an eligible paired device, move to the Gateway, reclaim                                                                                                                                                   | `operator.write`                                                                                                    |
  | Dispatch to a named cloud profile                                                                                                                                                                                             | `operator.write` plus administrator authority or a role's `workerProfiles` grant for the session's verified creator |
  | Setup, moves to a profile, target-less project-profile lookup, profile configuration, infrastructure pairing, Connect machine, raw environment lifecycle, direct `execNode`, incognito sessions, arbitrary host or node paths | `operator.admin`                                                                                                    |

- **The selected runtime lacks cloud placement support** — choose a model whose runtime supports it. The bundled OpenClaw and Codex runtimes do; undeclared runtimes remain local-only.
- **Codex cannot use a cloud profile** — verify that the profile advertises `remote-exec`, the Gateway enables a trusted Codex plugin installation, and `gateway.nodes.commands.allow` includes `codex.exec-server.stdio.v1` without a matching deny rule. Approve the exact node invocation when prompted.
- **The portal tool is unavailable on a worker** — the placement sandbox doesn't offer `portal`. Move the session back to the Gateway with `sessions.move`.

### Setup secrets

- **Unsupported CLI or missing runtime helper** — setup secrets need Crabbox's native egress helper on an owned coordinator Linux lease. Update the CLI, or reinstall the matching complete Crabbox release.
- **Coordinator login error** — run `crabbox login --url <broker-url>` on the Gateway host.
- **Proxy unavailable** — check the Gateway's secret proxy prerequisites, then restart the Gateway. These errors never fall back to plaintext or direct secret egress.
- **Unmapped repository secret** — add its name to the profile's `settings.setupSecrets`.
- **Missing or unbound store entry** — save it as a protected secret and bind its exact HTTPS destination with `openclaw secrets store set <NAME> --allow-host <host>`.
- **Profile still uses `setupEnv`** — run `openclaw doctor --fix` and resolve the reported bindings or conflicting values. Reserved names such as `OPENCLAW_*` need a manual rename of the environment key and setup command. See [setup secret migration](/gateway/doctor/config-migrations#cloud-setup-secret-migration).

### Dispatch, setup, and enrollment

- **`session changed before sessions.dispatch; retry dispatch`** — retry dispatch. The Gateway log line `Session authorization facts changed` names the changed fields without their values.
- **Dispatch fails after worker setup** — provider cleanup continues in the background. `Worker environment cleanup will retry` in the Gateway log means cleanup failed; reconcile that lease first.
- **Client timeout while dispatching** — `openclaw gateway call` defaults to 10 seconds; pass a longer `--timeout`. Dispatch continues on the server, and an identical retry joins it instead of provisioning another worker. A retry with a different profile or session identity is rejected.
- **A worker environment can't be read** — its saved row is malformed. Allocation and cleanup that depend on ownership are blocked until it is repaired. Stop the Gateway, reconcile provider resources and session ownership against known-good records, repair the row, and restart. Do not delete the row while its resources or ownership are unresolved.
- **`coordinator read retry N/M reason=timeout` with `context deadline exceeded`** — appears with `Crabbox profile setup failed`, `Crabbox node runtime preparation failed`, or `Crabbox node enrollment setup failed`. OpenClaw already retried up to three times. Check coordinator availability before dispatching again.
- **`Crabbox profile setup failed with exit code 4: lease_id_conflict:`** — setup without protected secrets is retried up to three times. If the conflict persists, the incomplete lease is stopped and the final error is reported. Other exit-4 failures are not retried.
- **`provider=<backend> does not support fixed idempotent lease IDs`** — select a Crabbox backend with fixed lease ID support. Do not remove `--lease-id`.
- **`lease <id> claim changed; retry`** — upgrade to Crabbox 0.85.0 or later. Run `openclaw doctor --fix` for the managed CLI, or upgrade the executable in `settings.binary`.
- **`Crabbox ... failed with exit code 7` and `pending signed finish`** — the command finished but its signed finish is unconfirmed. If automatic recovery fails, run the exact `crabbox receipt ... --recover ... --expected-signer ... --expected-finish-sha256 ...` command from the error on the Gateway host, with the original Crabbox account and coordinator. Keep the pending file and pins.
- **Crabbox setup cannot reach the lease** — check the backend's networking and setup-transport requirements in the [Crabbox provider reference](https://crabbox.sh/providers/index.html), then run `crabbox doctor --provider <backend> --json`.
- **Provider authorization fails after `doctor` passes** — read-only readiness does not prove permission to allocate or tear down. Inspect the denied action and the provider's requirements.
- **Direct allocation is denied** — Crabbox's `directLeases: deny` blocks providers outside `directLeaseAllow`. Use the configured coordinator path or correct the Crabbox configuration.
- **AWS instance-role attestation fails** — clear `aws.instanceProfile` and `CRABBOX_AWS_INSTANCE_PROFILE`. Use `openclaw doctor --fix` to diagnose a failed managed Crabbox installation.
- **A Linux profile allocates another operating system** — update the Gateway.
- **Crabbox inspection reports coordinator read retries** — if inspection still fails after its two-minute limit (five minutes for Machine0), check the coordinator and run `crabbox inspect --provider <backend> --id <lease> --json`.
- **Crabbox command execution fails** — use the exit code, signal, and stderr tail in the error to find a missing dependency or terminated process.
- **Crabbox output was truncated** — structured JSON is limited to 16 MiB, diagnostics to 64 KiB. Run the reported command directly to see its complete output.
- **Node toolchain download or SHA-256 verification fails** — allow HTTPS to `nodejs.org`, and check the download proxy and disk space. Linux x64/arm64 images need compatible glibc, `curl`, `tar`, and `sha256sum`. macOS and Windows need supported Node and tar from the image or `settings.setup`. Fix an unsupported repository Node requirement in its version declaration. See [Automatic Linux Node toolchains](/gateway/cloud-workers/setup-and-bundle-installation#automatic-linux-node-toolchains).
- **`gh: command not found` on a cloud worker** — install GitHub CLI in `settings.setup` (see [The setup command](/gateway/cloud-workers/setup-and-bundle-installation#the-setup-command)) or on the paired worker host. Crabbox developer images include it.

### Bootstrap downloads and node enrollment

- **Cloud bootstrap requests a rebuild** — run `pnpm build` in the Gateway source checkout, then restart the Gateway and retry. If the error names `sqlite-worker-fault.worker.mjs`, update the checkout before rebuilding.
- **Cloud bootstrap download fails** — transient transport failures and HTTP 502/503/504/520/521/522/523/524/530 are retried, resuming partial files, and stop after nine consecutive failures without progress. Integrity, identity, unsafe-path, TLS-pin, and HTTP 401/403/404/409/410/525/526 failures stop immediately. Use the phase in the error:

  | Error phase     | Check                                                                                                            |
  | --------------- | ---------------------------------------------------------------------------------------------------------------- |
  | `download TLS`  | The provider's outbound policy and the Gateway's TLS endpoint, from the worker as well as from the Gateway host. |
  | HTTP status     | Proxy routing and download authorization.                                                                        |
  | `download body` | The interrupted transfer, local disk, or the archive-integrity error.                                            |

- **`ECONNRESET` / connection reset from the worker** — the worker cannot reach the Gateway public origin in the error. Probe it from inside a provider sandbox, for example `curl -v --connect-timeout 15 --max-time 30 https://gateway.example.com/`. Any HTTP response means TLS works. Some providers, including Daytona, reset TLS to quick-tunnel hostnames such as `*.trycloudflare.com`. Set `gateway.publicOrigin` to a hostname reachable from that provider, then retry.
- **Node enrollment times out** — inspect the download or install error, process state, and node-log tail in the enrollment error. Verify that:
  - The box has supported Node.js and tar. Explicit npm profiles also need npm and registry access; repository seed and setup preparation needs npm, npx, and Corepack.
  - The box can reach the Gateway's advertised TLS URL.
  - Your proxy forwards `/__openclaw__/worker-bootstrap/artifacts/<sha256>` and the public worker/node WebSocket routes.
  - For `proxy_attribution_required`, the reverse proxy's source address is in `gateway.trustedProxies`.

  Enrollment gets 45–95 minutes depending on artifact size, and pairing lasts for that window.

### Repository preparation

- **`Could not reach GitHub`** — transport and server failures are retried up to three attempts; permission and rate-limit rejections are not. Check GitHub availability and repository access, then retry dispatch.
- **`clone-failed` or `checkout-failed`** — use the Git stage, exit status, and stderr in the placement error to check Git on the node, repository access, or connectivity.
- **Prepared project Git verification fails** — operations allow up to ten minutes. A `git fsck` timeout can indicate slow reads from a new snapshot; an unsuccessful exit means the worker's Git object store needs investigation.
- **Windows workspace transfer reports `Filename too long`** — update the Gateway and reprovision the worker.

### Warm images

- **A warm image is unavailable** — an admitted allocation keeps its original cold or checkpoint choice through retries. If its checkpoint cannot be forked, resolve the provider error or stop that allocation before starting a replacement.
- **Warm-image migration or capacity blocks dispatch** — run `openclaw doctor --fix` for legacy state. For capacity, stop outstanding workers or resolve pending image cleanup with `openclaw crabbox warm-images`.
- **`checkpoint mode must be auto, native, or archive` and a paused capture** — use Crabbox 0.85.1 or newer at the profile's executable path, or run `openclaw doctor --fix` for the managed CLI. Capture is retried after `warmImages.refreshAfter`. An already-uncertain capture still needs [paused-capture recovery](/gateway/cloud-workers/warm-images#recover-a-paused-capture), found in the repository sheet or **Advanced → Machine images**. Set `settings.warmImage: false` to stop capture attempts.
- **Project image capture fails** — resolve the provider diagnostic in the session, such as a checkpoint quota rejection. Enrollment stays blocked until the capture is reconciled.

### Running turns and workspace results

- **"The node disconnected before the turn finished"** — restore the node and inspect session state before sending another message.
- **`Worker transcript commit failed; check Gateway logs.`** — inspect the `worker transcript commit failed` warning before retrying. Temporary admission failures reconnect and retry automatically. A failure does not prove that nothing was persisted.
- **Node worker launch is rejected** — the error includes the node's diagnostic. `INVALID_REQUEST` usually means the Gateway and node run different releases; update the older one. If cancellation could not be confirmed, inspect the worker's state before retrying.
- **Worker runtime updating after a Gateway update** — messages wait for the install, which keeps the machine and workspace. Stuck-session diagnostics show `worker:runtime_refresh` for a waiting turn and `worker:runtime_install` for a first dispatch. If it fails, inspect the worker-environment logs. See [Update the Gateway and worker runtime](/gateway/cloud-workers/session-lifecycle#update-the-gateway-and-worker-runtime).
- **`Cloud worker finished, but its workspace result could not be reconciled`** — read the detail after `node workspace command failed (<code>)` and the node-host log. For `workspace quiescence refuses root-owned worker sessions`, update the node host as well as the Gateway.
- **`Cloud worker workspace recovery could not complete`** — the turn did not start, and the previous result stays pending. For `Workspace Git inspection is unavailable; update and reconnect the node host`, update OpenClaw on that device, reconnect it (`openclaw node restart` for a headless node), and send the turn again.
- **"The previous cloud turn's workspace result is still reconciling"** — wait, then retry the turn. Restarting the Gateway is safe.
- **Repeated local workspace reconciliation** — compare `plan`, `target`, and `outcome` on the `Local workspace reconcile finish` log lines. `aborted` means the attempt failed, not that the caller cancelled; `abortReason` gives the cause (`operation-failed` when unclassified) and `phase` the last phase entered.
- **Cloud workspace conflict notice** — the turn completed and kept your local version of each listed path. No retry is required. On iOS, tap the conflict count to see paths and copy the result reference. See [Resolve conflicts](/gateway/cloud-workers/session-lifecycle#resolve-conflicts-and-queued-follow-ups).
- **Cloud session disk-space warning** — delete unneeded files from the remote workspace or stop the worker before large writes. The warning clears after a sample shows enough free space.
- **Session shows a reclaimed or suspended badge after being idle** — expected when its profile sets `suspendAfter`. The next message provisions a replacement.

### Publication

- **GitHub publication failed** — open **Agents → Tools → GitHub Identity** and confirm the effective `@login`, scope, access expiry, and refresh state. Reconnect GitHub in **Settings → Profile → GitHub accounts** when refresh is expired or unavailable; use a managed PAT only as a fallback.
  - _Push rejected:_ check repository write access and branch drift. The broker never rewrites published history. If the published branch no longer fits, apply your edits on top of its head, or use a new session branch and replacement PR. Do not repeatedly publish the same divergence.
  - _Branch can't be observed:_ restore read access or connectivity. Do not assume the branch is absent.
  - _Pull request rejected:_ grant pull-request write access, then retry **Publish PR** or call `github_publish` again.

  Publication always pushes the commit at the session worktree's HEAD to the session branch, even if you rename the local branch or detach HEAD.

- **Repository publication is unavailable** — Git clean filters, unsafe Git configuration, or failed snapshot validation can prevent a publishable checkpoint. Accepted changes are still preserved. Correct the repository configuration, then run another turn or save an edit before publishing again.

### Leases, expiry, and cleanup

- **A worker expires despite heartbeats or an open desktop** — heartbeats refresh idle time, not total lifetime. Defaults are 30 minutes for TTL and idle, with a four-hour maximum; owner or organization policy can clamp a live lease. Inspect the lease with `crabbox inspect --provider <backend> --id <lease> --json`, and save work before expiry.
- **Capture reports insufficient lifetime or an extension refusal** — optional capture is skipped visibly; required capture fails preparation. Do not repeat extensions indefinitely.

  | Code                                                        | Meaning                                                                                |
  | ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
  | `lease_extension_denied`, `lease_extension_budget_exceeded` | No extra time was granted.                                                             |
  | `lease_extension_not_advancing`                             | The target or policy cap cannot advance.                                               |
  | `lease_not_active`                                          | The lease cannot be revived.                                                           |
  | `lease_extension_unsupported_provider`                      | The provider, such as Daytona, fixes TTL at creation. Set enough TTL when creating it. |

  If only the direct guest refresh failed, the old on-box deadline can remain active. Reconcile with the same fixed total TTL and Crabbox state.

- **A worker remains `destroying` with `has no local claim`, `does not match a valid ... claim`, `no exact resource-bound local claim`, or `strict claim identifier mismatch`** — a missing local record does not prove the machine is gone. Check the exact lease in the provider inventory, then restore the correct Crabbox state or follow the provider's ownership-recovery procedure before retrying Stop.
- **A worker stays in `destroying` after its lease was never admitted** — update the Gateway. The next reconciliation completes teardown when both the coordinator read and release report `404/not_found`.
- **Cleanup reports `lease_id_conflict: fixed Machine0 lease ... has an unresolved create attempt`, or requires Machine0 authentication** — run `crabbox inspect --provider machine0 --id <lease> --json` with the original account and Crabbox state, and reconcile that account before retrying Stop. A coordinator `not_found` does not prove a direct Machine0 resource is gone. Automatic cleanup parks after ten attempts or one hour, and stays parked across restarts until you choose Stop.
- **Archive fails** — active session work must finish stopping first. A client timeout does not cancel an accepted request, so check the archive state before retrying. An already-failed worker can be archived while cleanup is pending.
- **Lease housekeeping** — these commands act on leases directly:

  | Command                                             | Effect                                                                                               |
  | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
  | `crabbox list --provider <backend> --json`          | Read-only list of live leases. Add `--retained` for terminal resources whose cleanup is unconfirmed. |
  | `crabbox stop --provider <backend> --id <lease>`    | Destructive: releases the lease. Add `--wait` to block until cleanup is reconciled.                  |
  | `crabbox release --provider <backend> --id <lease>` | Destructive: releases the lease.                                                                     |

  Absence from the live list is not proof of completion. A temporary heartbeat failure only warns; the next renewal is still scheduled.

<a id="other-symptoms" />

### Linux resume errors

If Linux resume reports `kill EPERM` or a missing `/proc` file, update the Gateway and retry. If OpenClaw cannot verify process ownership, release and reprovision the worker.

## Slow first reply

Enable debug logging (`logging.level: "debug"`) on the Gateway and node to compare startup timings. Records contain identifiers and timings, not prompts, message content, or credentials. See [logging](/gateway/logging).

Cloud devices emit `worker-startup` records with a phase, a Unix timestamp in milliseconds (`atMs`), and a process ID (`pid`). The node forwards up to 64 per turn to its `node/worker` debug logs.

| Compare                                                                | To find                                                                                                                        |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `connect-start`, `socket-open`, `hello-sent`, `hello-ok-received`      | Connection and admission latency.                                                                                              |
| `Worker Gateway proxy phase` at `upstream-open` and `upstream-adopted` | Upstream opening time for process-hosted turns, matched by `proxyId`. Container-hosted turns connect directly.                 |
| `preparation-start`, `preparation-ready`                               | How much preparation overlaps admission.                                                                                       |
| `skills-*`                                                             | Skill lock and file copying time. It overlaps host lookups, so don't add the durations.                                        |
| `github-*`                                                             | GitHub identity and checkout setup. `github-checkout-end` also appears after a failed best-effort checkout, so check warnings. |
| `turn-runtime-imported`, `prompt-tools-ready`, `turn-admit-sent`       | Local preparation after admission.                                                                                             |

On the Gateway, match `worker hello ingress` and `worker hello-ok sent` by `connId`. The sent record includes `admissionMs`, `elapsedMs`, and `bytes`, and excludes network transmission time.

## Slow launch or admission frames

Match `Worker launch phase` lines by `invokeId` or `launchId`, and `Worker hello phase` lines to `worker hello-ok sent` by `connId` and `runId`. Calibrate clocks before comparing timestamps across hosts.

| Field                  | Meaning                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `elapsedMs`            | Time from the encoded frame entering the transport to write completion (`frame-written` phase). |
| `socketBytesWritten`   | Physical bytes written, including other writes on the same connection.                          |
| `bufferedAmountAtSend` | Bytes already queued when the send began.                                                       |
| `eventLoopDelayMs`     | Largest timer drift above a 10 ms sampling interval, over the `eventLoopSampledMs` window.      |
| `outcome`              | `written` or `error`. A successful write is not a peer acknowledgement.                         |
| `frameBytes`           | UTF-8 size of the WebSocket JSON frame (`frame-send` phase).                                    |

- **Slow write, large timer drift:** look at Gateway event-loop work.
- **Slow write, little drift:** look at queued writes, compression, and socket backpressure.
- **Fast write, late device receipt:** look at transport, proxy forwarding, or the receiving process.
