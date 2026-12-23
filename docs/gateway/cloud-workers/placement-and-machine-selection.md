---
doc-schema-version: 1
summary: "Codex on a paired device, either harness on a cloud profile, and per-session operating system and machine class"
title: "Placement and machine selection"
read_when: "You are choosing where a session runs, or overriding its operating system or machine size."
---

Choosing the machine a session runs on: an explicitly authorized paired device, a Crabbox cloud profile for either harness, and per-placement operating-system and machine-class overrides.

## A deployment-required OpenClaw destination

An operator can set
[`cloudWorkers.requiredProfile`](/gateway/config-cloud-workers#required-worker-profile)
when every session must use one OpenClaw worker profile. Control UI displays that
destination without a chooser; it is not a user-selected cloud worker. The
Gateway owns placement, including an empty managed workspace for a chat without
a repository, and rejects attempts to select a local or different execution
target. Normal users do not need manual dispatch privileges.

Sessions that require sandboxing cannot use a paired-device profile, including
as the deployment-required destination. Choose a cloud worker profile for those
sessions. A paired device's managed workspace does not confine its OS account.

If preparation fails, the initial message remains unsent and the existing
placement recovery flow offers Retry or Stop. There is no local fallback. The
optional selection procedures below apply when the Gateway has no required
profile.

## Codex on a paired device

Paired-device Codex placement requires the `codex` plugin to be installed and
enabled in both the Gateway's configuration and the node's own local
configuration. Include `codex` in `plugins.allow` on either machine when that
machine uses a plugin allowlist. It also requires a connected session-capable
node that advertises `codex.exec-server`, and an explicit
`gateway.nodes.commands.allow` entry for `codex.exec-server.stdio.v1`. Approve
the node's updated pairing surface if needed. Before each exec-server launch,
OpenClaw also requires the normal node invocation approval; denying that
request does not start a process.

Codex launches its exec-server directly, so paired-device and cloud-node placement do not consume a worker slot and remain eligible when those slots are full. OpenClaw placement does not consume a worker slot either.

Approval permits process execution and filesystem access anywhere the node's
operating system account allows. The exact placement workspace controls the
starting directory and reconciled changes, not OS-level confinement. Trust the
paired device, and use a separate least-privilege OS account when isolation is
required.

<Warning>
Approving the launch does not override [Codex's native execution permissions](/plugins/codex-harness/placement#native-execution-permissions). The workspace is not an OS sandbox. Use a separate low-privilege node account to limit what the exec-server itself can access.
</Warning>

```bash
openclaw gateway call sessions.dispatch \
  --timeout 1500000 \
  --params '{"key":"agent:main:device-work","deviceId":"<paired-device-id>"}'
```

The Codex app-server, model connection, provider credentials, and transcript
remain on the Gateway. The paired node runs the managed Codex exec-server in
the transferred workspace and receives only sanitized process, filesystem,
capability-discovery, and HTTP operations over the existing node channel. It
does not launch an OpenClaw worker child. Credential-bearing HTTP requests are
rejected before they reach the paired device; run authenticated requests on the
Gateway or use an intentionally credential-free endpoint. Normal Codex turns
are supported, but `/btw` side questions are not yet placement-bound and fail
visibly. Completed changes return through the same placement workspace
reconciliation as worker turns. See
[Run Codex on a paired device](/plugins/codex-harness/placement#run-codex-on-a-paired-device)
for the exact allowlist configuration and lifecycle.

## Codex or OpenClaw on a cloud profile

The same configured Crabbox profile can host either harness. Select its profile row under **Cloud** after choosing an OpenClaw or Codex model; the selected runtime determines whether provisioning prepares a worker child or the managed Codex exec-server. Codex cloud-node execution requires the same explicit Gateway command allowlist and placement-scoped approval as paired-device execution. It never falls back to Gateway-local or SSH execution if the node command is missing, denied, or disconnected.

For cloud-profile placement, the equivalent RPC flow is:

Create a repository session, dispatch it, then send its first message. Profile dispatch requires `operator.admin` and is available only while at least one worker profile is configured:

```bash
openclaw gateway call sessions.create \
  --params '{"key":"agent:main:big-refactor","repository":{"url":"https://github.com/example/project.git","ref":"main"}}'

openclaw gateway call sessions.dispatch \
  --timeout 1500000 \
  --params '{"key":"agent:main:big-refactor","profileId":"aws"}'
```

Omit `ref` to use the repository's remote default branch. A branch, tag, or commit must be fetchable from that repository. The first successful preparation pins the exact commit; later dispatches restore that commit and the accepted checkpoint even if the branch moves. Do not combine `repository` with `cwd`, `projectId`, `projectGitUrl`, `worktree`, or worktree naming options, and do not include an initial message in this create request. Sending before active placement is rejected with dispatch guidance.

To keep the existing Gateway-source flow, create with `{"worktree":true,"cwd":"/path/to/repo","worktreeName":"big-refactor"}` instead. `projectGitUrl` still means a Gateway-managed project clone.

Repository preparation pins immutable source metadata before eligible cloud allocation without creating a managed Gateway checkout. Selecting prepared capacity and binding it to a session verify current access and visibility, including a new dispatch requested after a graceful restart. Public and private preparation identities remain separate. Private preparation uses authenticated temporary Git objects on the Gateway and transfers only a verified pack to the worker. An already-active session keeps its checkout and saved changes across restart; this does not re-admit prepared capacity or revoke downloaded files when GitHub access changes. Providers without project preparation keep ordinary checkout after enrollment. Public sources can use anonymous access only when no shared or native GitHub identity is configured; an unavailable configured identity remains an error.

Ordinary checkout and repository restoration to the Gateway use the same identity admission: a configured identity that cannot be read or verified stops the operation before Git runs. Reconnect or refresh that GitHub identity in Settings, then retry the dispatch or move.

Repository preparation and prepared checkout adoption do not transfer GitHub credentials to workers. Subsequent OpenClaw worker turns use the effective shared or native GitHub identity through the existing [per-turn credential binding](/gateway/config-tools/github-identity), when one is available.

Private repository fetches use the effective shared [`tools.github`](/gateway/config-tools#tools-github) identity. Access through the Control UI repository picker does not by itself authorize that worker identity, and personal publication credentials are never used for the checkout.

Repository setup uses the existing executable `.openclaw/worktree-setup.sh` contract on the node. It runs only when creation requested setup as an administrator and the current dispatch caller is also an administrator. An interrupted initial setup requires an administrator to retry dispatch unless the node attests that the admitted setup already completed. Prepared adoption and checkpoint restoration do not rerun setup. There is no local source from which to copy `.worktreeinclude` files.

## Provider identity in the picker

Cloud profile rows and the selected Place chip show the configured backend, including AWS, Azure, Daytona, Google Cloud, and Hetzner. Machine0 and Incus use a server glyph; local containers use a box; other backends use a cloud. The profile name remains unchanged, and accessible labels include the backend even when a profile is named `production`. Renaming a profile never changes its provider mark.

In New Session and Move, recognized cloud-provider profiles appear before local containers, Incus infrastructure, and custom or unidentified backends. Each group stays alphabetical by profile name. Machine0 belongs to the cloud-provider group even though it uses a server glyph; profile names never determine the group. The Gateway and paired-device sections keep their existing order.

On phones, the New Session environment and workspace controls stack vertically and grow to at most 90% of the available row width. Long selected names stay on one line and fade at the trailing edge instead of wrapping. The operating-system and machine summary sits below the environment name without a leading separator. Desktop controls remain horizontal.

Providers may supply this optional read-only identity through their presentation hook. If it is unavailable, the picker keeps a generic icon. The display ID does not change routing, allocation, permissions, or operating-system and machine selection.

<a id="choose-a-machine-class-per-session" />

## Choose an operating system and machine class per session

A worker profile's `settings.target` and `settings.class` remain its defaults; an omitted Crabbox target means Linux. In the Control UI New Session picker, hover or focus a configurable profile under **Cloud** to open its **Operating system** and **Machine** options. Only available operating systems appear. Before the profile is selected, dashed outlines identify its defaults. Choosing any option selects that profile and activates the default for the other setting. The machine list shows classes for the selected operating system, plus any classes that apply to every system, with reported vCPU and RAM when available and the default marked. Changing the operating system clears a selected class if it is unavailable for that system.

New Session, Dispatch, Move, and Restart submit the machine and operating system shown in the picker. Explicit selections and configured defaults take precedence. Without a configured machine default, the picker prefers a class only when its reported vCPU and RAM are both no larger than every other available class for that operating system. Equal shapes keep provider order. Unknown dimensions or a CPU/RAM tradeoff keep the first catalog choice. This is a hardware-size preference, not a price or workload-capacity guarantee; class names such as Small do not rank consistently across operating systems.

The selected profile row and the closed picker show the operating system and machine in muted text beside the profile name, using the selected values or profile defaults. Only metadata reported by the provider is shown. To override the operating system or size for one new placement over RPC, pass `os` and/or `machineClass` with `profileId`:

```bash
openclaw gateway call sessions.dispatch \
  --timeout 1500000 \
  --params '{"key":"agent:main:big-refactor","profileId":"aws","os":"linux","machineClass":"tiny"}'
```

The bundled Crabbox provider advertises Linux, Windows (WSL2), native Windows, and macOS when the selected backend reports the matching target. Before reading the catalog or starting a worker, the plugin resolves a supported Crabbox binary, automatically installing its managed copy when the selected binary is outdated or missing. Every target uses the same supported version; an old local CLI no longer hides non-Linux targets. See [Crabbox configuration](/gateway/config-cloud-workers#crabbox-profile) for the managed installation policy. Desktop supports Linux, native Windows, and prepared macOS images; WSL2 desktops are unsupported. Warm images remain Linux only. See [desktop prerequisites](/gateway/cloud-workers/desktop). The **Operating system** section appears when the catalog includes available operating-system choices; Crabbox reports the available targets, and each Crabbox machine option identifies its `os`.

Select `windows/normal` for native Windows and `windows/wsl2` for the Linux environment inside Windows. Native Windows runs `settings.setup` as PowerShell and requires supported Node.js and npm on the guest. Headless Windows workers additionally require Crabbox's detached-process launcher. Profiles with `settings.setup` only offer OS and machine choices using the configured target's interpreter: PowerShell for native Windows, POSIX for the other targets. Cross-interpreter overrides fail before allocation; configure a separate native Windows profile instead of reusing a Bash setup recipe. Profiles without setup retain all backend-supported choices. See [Worker setup and bundle installation](/gateway/cloud-workers/setup-and-bundle-installation#native-windows-prerequisites).

The picker offers provider-reported classes plus the configured default, even
when that default is absent from the catalog. It shows reported vCPU and RAM
independently; missing or unsupported dimensions stay unknown, including on
selectable macOS classes. It never guesses hardware from native type names.
Unavailable or unusable catalog metadata hides the machine selector, but the
profile remains selectable: dispatch or Move without an override preserves its
configuration. See [Crabbox machine catalog](/gateway/config-cloud-workers#crabbox-machine-catalog)
for catalog filtering, limits, and dimension formats.

Successful catalogs, including valid empty catalogs, are cached for the Gateway lifetime. Failed checks are retried by the next discovery request; a Gateway restart is not needed to recover.

Mapped Machine0 classes appear even when Crabbox omits the legacy `classes` summary. These static mappings describe class choices, not current capacity or availability. OpenClaw does not translate provider-native size catalogs into classes. Keep native size selection in Crabbox's configuration: an explicitly configured native size still takes precedence over a class, so the picker cannot override that pin or promise a resize. Acceptance of native server types through `machineClass` is backend-specific, not a universal Crabbox contract. An admitted machine choice remains fixed for that placement and is reused by provisioning retries; catalog changes do not rewrite it. `os` and `machineClass` are valid only with `profileId`, not `deviceId` or `autoDevice`. Omitting either field uses the corresponding profile default.
