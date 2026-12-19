---
summary: "What `plugins uninstall` removes, how `plugins update` resolves sources, channels, pins, and integrity drift, and reloading edited plugins"
title: "Uninstall and update plugins"
read_when:
  - You want to remove a plugin and know exactly what uninstall touches
  - You want to update a plugin and understand pin, channel, and integrity rules
  - You want to reload an edited plugin without restarting the Gateway
---

This page covers removing and updating installed plugins, and reloading edited
plugin code without restarting the Gateway.

With a running Gateway, ordinary uninstall waits for the package runtime owners
to stop before removing files. Plugin updates require the Gateway to be stopped;
they do not write alongside a running owner. Without a running Gateway, these commands save changes
for its next startup. See [Install plugins](/cli/plugins/install#install) for
installation sources and Gateway-host path requirements.

If the Gateway rejects a lifecycle request because another operation is still
running, the CLI honors its retry delay within the existing request timeout.
Connection failures and failures after a mutation starts still stop the command.

## Uninstall

```bash
openclaw plugins uninstall <ids...>
openclaw plugins uninstall <ids...> --dry-run
openclaw plugins uninstall <ids...> --keep-files
openclaw plugins uninstall <ids...> --force
```

`uninstall` removes plugin settings from `plugins.entries`, the persisted plugin index, plugin allow/deny list entries, and any `plugins.load.paths` entry that exactly resolves to the recorded install path. It leaves only an exact `enabled: false` entry for each removed plugin id. This marker records the explicit uninstall choice so remaining model, provider, or channel selections do not automatically reinstall the package during startup repair. Explicitly installing the removed package again enables it when its required settings are present. Use `--no-enable` to keep it disabled. For a package with multiple child entries, any child id resolves to the package owner; uninstall removes every sibling's policy and slot/channel references, the one package install record, and the managed directory once. Linked path installs also remove an exact entry for their recorded source path. Parent directories, child paths, prefix matches, and unrelated load paths are preserved. Unless `--keep-files` is set, uninstall also removes the tracked managed install directory, but only when it resolves inside OpenClaw's plugin extensions root. If the plugin currently owns the `memory` or `contextEngine` slot, that slot resets to its default (`memory-core` for memory, `legacy` for context engine). Saved OAuth sign-ins for the plugin's HTTP MCP servers are removed too, so reinstalling the plugin starts signed out; a server under `mcp.servers` with the same name and URL keeps its credentials. If a sign-in cannot be removed, uninstall still completes and prints a warning.

For a channel plugin, `uninstall` also removes the channel's own config section, `channels.<channel-id>`, including its account settings and allowlists. The preview lists it as `channel config (channels.<channel-id>)`. `--keep-files` keeps the package files, not this section, and reinstalling the plugin does not restore it. Run `--dry-run` first and copy the section if you plan to reinstall.

Plugin entry and allow/deny cleanup uses case-insensitive policy IDs. A mixed-case
manifest ID leaves one lowercase disable marker, not conflicting entries
with different spellings. Package install records retain their exact owner ID.

Matching load-path references are removed before package files so symlink aliases cannot leave invalid config. With a running Gateway, runtime drain also precedes removal of the install record, including with `--keep-files` or a linked install. If runtime drain or file removal fails, the plugin stays disabled and tracked so you can retry uninstall.

If a matching load-path reference is added again while the runtime drains, uninstall keeps the files and asks you to remove that reference before retrying. Config writes through OpenClaw wait until file cleanup settles, including writes to shared config includes. Cleanup rechecks its authority before each deletion and stops if the operation is revoked.

`uninstall` prints a preview of what will be removed. Multi-entry packages name the package owner and every affected child before prompting. Pass `--force` to skip the confirmation prompt (useful for scripts and non-interactive runs); without it, uninstall requires an interactive TTY. `--dry-run` prints the same preview and exits without prompting or changing anything.

Manifest display names and plugin ids in the preview escape line breaks and
strip terminal control sequences. The stored manifest and plugin selection keep
their original values.

When several IDs are supplied, uninstall resolves the whole selection before
removing anything. Repeated IDs and children of the same package select that
package once. Packages are processed in first-requested order, with a separate
preview and confirmation for each. Cancellation or failure stops the remaining
removals; earlier successful removals stay committed. An invalid target rejects
the selection before any package is removed.

If a tracked package has no discovered plugin entries, uninstall can remove its exact install record and same-owner policy, including owner-keyed channel config that no other discovered plugin claims. This recovery is allowed only when no other install record shares its package path and no discovered plugin matches its id or recorded paths. Unrelated policy remains unchanged. Registry refresh rebuilds discovery metadata; it does not remove these orphan install records.

Discovered packages with missing, ambiguous, or conflicting ownership are still rejected without changing package files, config, or the installed index. Run `openclaw plugins registry --refresh`, inspect `openclaw plugins doctor`, and use `openclaw doctor --fix` for repairable legacy index state. If ownership is still ambiguous, reinstall the package before retrying update or uninstall.

<Note>
`--keep-config` is supported as a deprecated alias for `--keep-files`.
</Note>

## Update

```bash
openclaw plugins update <ids-or-npm-specs...>
openclaw plugins update --all
openclaw plugins update <ids-or-npm-specs...> --dry-run
openclaw plugins update @openclaw/voice-call
openclaw plugins update @acme/demo
openclaw plugins update openclaw-codex-app-server --acknowledge-install-policy-warning
```

Updates apply to tracked plugin installs in the managed plugin index and tracked hook-pack installs in shared SQLite state. They reuse the source that the user already chose when installing the plugin, so they do not require a second source acknowledgement.

Use `--dry-run` to preview updates without changing config, installed packages, or
saved state. Config checks are read-only too, so a preview can run while the
Gateway is running or against a backup copy.

Eligible official OpenClaw npm plugins follow the running host's release cohort
when their recorded selector is bare, `latest`, or an older OpenClaw release.
This applies to named updates and `--all`, so recovering a stale plugin uses the
same target as `openclaw update` and `openclaw update repair`. An explicit version
or tag supplied in the current command still takes precedence.

Supply multiple IDs or npm specs to update a selection, or use `--all` without
IDs. Repeated targets and sibling plugin IDs update their package once. An
explicit npm spec overrides an ID-only selection of the same package; two
different explicit specs for one package are rejected. Unknown targets and
conflicting selections fail before updates start, including with `--dry-run`.
The existing bulk updater processes plugin packages and then hook packs, retains
successful updates when another package fails, and saves changes for the next
Gateway start. Stop the Gateway through its service owner before updating.

Before activating a replacement, plugin updates apply its Doctor config repairs
through the normal backed-up config writer. This preserves settings such as a
previously configured webhook endpoint. Retrying an already-current package also
finishes pending config-only repairs. Replacement installs (`plugins install
--force`) use the same repair owner. If a required Doctor artifact cannot load or
a recorded data migration still needs maintenance, the command fails before
activation and names the repair to complete. Follow the reported repair guidance
before retrying; data migrations require `openclaw doctor --fix`. Disabled plugins
keep their pending inputs without running state migrations; unrelated pending
migrations remain preserved.

When a repair moves a setting, updates retain authored environment references
such as `${LISTENER_HOST}`, including settings in a single owned `$include` file.
The replacement plugin's Doctor contract handles both the resolved value and the
authored reference before the config is saved. Values already saved as literals
stay literals; the updater cannot recover a reference that an earlier update lost.

Recovery keeps the published package generation when config rollback is not
confirmed. The command reports the failure without claiming runtime activation.

If update finalization fails, the error reports the original cause first and retains any rollback failures as additional diagnostic context. A failed rollback remains retryable; a successfully committed or rolled-back install is not applied again during cleanup.

If another process holds plugin files during replacement, the updater restores
any removed files from its backup without overwriting the held files. Stop the
Gateway and any other process holding those files, then retry. If restoration
cannot finish, the error names the retained backup recovery path; keep that
backup until recovery is complete. Uninstalling the plugin is not required.

On source installations, a selected plugin built with the host stays in use. Named updates, `--all`, and stable/beta core updates report why the registry copy was not admitted and leave its dormant install record unchanged. Package ownership checks still apply to plugins being updated; explicit plugin paths retain their selection priority.

During `openclaw update`, a locally linked plugin with an explicit load path keeps its selection even when OpenClaw bundles the same plugin ID. The update reports the retained plugin and path as a warning; update that plugin at its source. Linked path records are excluded from package-update ownership reconciliation, so stale package metadata does not turn link retention into an update failure.

`update --all` reports and skips orphaned path-source install records so remaining plugins can update. Remove an orphan record with `openclaw plugins uninstall <id>` when its files are no longer needed.

A plugin selected through `plugins.load.paths` is operator-managed. Named updates and `update --all` report it with a `plugin-operator-managed` warning and skip it so remaining plugins can update; the selected copy and any install record it shadows stay unchanged. Update that copy at its source, or remove its path from `plugins.load.paths` to use the managed installation again.

<AccordionGroup>
  <Accordion title="Resolving plugin id vs npm spec">
    When you pass a plugin id, OpenClaw starts from its recorded install source. For a multi-entry package, a child id resolves to its package owner and updates every sibling together. If the new package version removes or renames children, OpenClaw removes the retired children's entries, allow/deny policy, exact child load paths, channel config, and memory/context slot selections while preserving retained/new children and unrelated plugins.

    On the stable update channel, trusted official plugins with saved prerelease channel tags (`@alpha`, `@beta`, `@next`, `@rc`, `@canary`, `@nightly`, or `@dev`) follow core's stable release. Updates prefer the version matching core, or `latest` when that version is unavailable, and warn before saving `latest` after success. The saved `@latest` selector keeps this core preference and version floor on every subsequent stable update. A compatible replacement must be stable and at least core's release cohort; otherwise the installed plugin and selector stay in place with a warning. This applies to named updates, `--all`, and managed core-update convergence. Older records do not distinguish automatically saved channel tags from user-selected tags, so both follow this policy. Use an exact version or an explicit selector in the current command to retain a deliberate selection.

    Third-party plugins, custom dist-tags, and an explicit beta update channel keep their selected release line. This channel-tag recovery does not change exact-version or range selectors; the separate managed release-pin recovery below still applies.

    The narrow exception is a trusted official package completing a catalog-declared plugin id replacement. That update starts from the catalog package selector so the renamed manifest can replace the legacy id.

    Verified OpenClaw-owned npm and official ClawHub plugins resume automatic updates when their recorded exact OpenClaw release is no newer than core and their catalog source follows the default release line. The update uses the existing channel and compatibility rules, retains the recorded registry, and saves the default selector only after a successful install or an unchanged-artifact verification. For npm installs, recovery can save the default selector without downloading or reinstalling when the existing version and recorded artifact identity already match the target.

    An explicit npm version or tag supplied in the current command remains authoritative. Newer release pins, independently versioned packages, third-party packages, local, Git, marketplace, and custom ClawHub sources keep their existing selectors. An npm registry mirror stays in use while eligible official npm packages receive recovery. If a retained pin has a newer available release, OpenClaw prints an explicit replacement command. ClawHub selector replacement uses `plugins install clawhub:<package> --force` because `plugins update` accepts explicit selector overrides only for npm records.

    Older official-plugin syncs could save an exact version without a user request. Those records do not distinguish automatic pins from manual ones, so qualifying older OpenClaw release pins resume automatic updates in both cases. The same recovery applies to targeted updates, `--all`, `openclaw update`, and `openclaw update repair`. A failed replacement keeps the previous install record for retry.

    For npm installs, you can also pass an explicit npm package spec with a dist-tag or exact version. OpenClaw resolves that package name back to the tracked plugin record, updates that installed plugin, and records the new npm spec for future id-based updates.

    Passing the npm package name without a version or tag also resolves back to the tracked plugin record. Use this when a plugin was pinned to an exact version and you want to move it back to the registry's default release line.

  </Accordion>
  <Accordion title="Beta channel updates">
    Targeted `openclaw plugins update <id-or-npm-spec>` uses the configured update channel when present. Otherwise, recognized official plugins inherit OpenClaw's registry channel. Bulk `openclaw plugins update --all` uses the same registry-channel resolver for official plugins. Moving selectors remain moving even when the downloaded artifact has an exact version; recovered OpenClaw release pins follow that same policy.

    `openclaw update` resolves plugin targets from the newly installed core. npm and ClawHub default-line updates on the beta channel select the newer of the package's `beta` and `latest` releases; for unversioned or `@latest` npm selectors, when that release needs a newer plugin API than the core exposes, the newest compatible older beta or stable release is used instead. A ClawHub `@beta` choice can fall back to the recorded default/latest selector when that release is unavailable. Integrity, compatibility, trust, install-policy, and capability-consent failures do not trigger source fallback. An unavailable plugin update leaves a notice without failing an otherwise successful core update. Explicit selectors retain their meaning, with the managed OpenClaw release-pin recovery described above.

  </Accordion>
  <Accordion title="Existing plugin source choices">
    Updates retain the recorded npm or ClawHub source. Older install records do not distinguish automatic ClawHub selection from an explicit `clawhub:` request, so OpenClaw does not silently switch those records to npm. To change an existing plugin deliberately, review and run `openclaw plugins install npm:<package> --force`. Automatic externalization of an image-owned bundled plugin uses npm first and its declared ClawHub source second.

    Version checks report the compatible update available from that recorded source. ClawHub and npm can publish at different times, so the reported target can be older than core or the latest npm package. Updating core does not require switching registries.

  </Accordion>
  <Accordion title="Version checks and integrity drift">
    Before a live npm update, OpenClaw checks the installed package version against the npm registry metadata. If the installed version and recorded artifact identity already match the resolved target, it avoids downloading or reinstalling. A requested selector change or managed release-pin recovery can still update the plugin index without rewriting `openclaw.json`.

    ClawHub updates also retain an unchanged installation when the verified artifact digest, package, version, and archive kind match the install record. For a bundle without `package.json`, OpenClaw reads the installed version from the bundle manifest. ClawHub compatibility and release-trust checks still run, and the installed package must pass the normal package validation and host-link audit. The archive is still downloaded and verified; damaged installs or changed artifacts use the normal replacement path. File-list-only releases without an attested archive digest are reinstalled.

    When a stored integrity hash exists and the fetched artifact hash changes, OpenClaw treats that as npm artifact drift. The interactive `openclaw plugins update` command prints the expected and actual hashes and asks for confirmation before proceeding. Non-interactive update helpers refuse the update unless the caller supplies an explicit continuation policy.

  </Accordion>
  <Accordion title="--acknowledge-install-policy-warning on update">
    `plugins update` uses the same warning acknowledgement as install, with `type: '<plugin>' to update anyway` in an interactive terminal. The policy is re-evaluated, and `block` or a policy failure remains terminal.
  </Accordion>
  <Accordion title="ClawHub Security Audit on update">
    Community ClawHub-backed plugin updates run the same exact-release trust check as installs before downloading the replacement package. Review outcomes are printed informationally and continue; blocked releases remain non-installable. Official ClawHub packages and bundled OpenClaw plugin sources bypass this release-trust check.
  </Accordion>
</AccordionGroup>

## Reload

```bash
openclaw plugins reload <ids...>
openclaw plugins reload <ids...> --json
openclaw plugins reload <ids...> --wait
```

Reload discovered plugins after editing their TypeScript source, imported helpers,
or manifest, including plugins selected through `plugins.load.paths`. The command
requires a running Gateway and waits for the replacement to finish without
restarting it. Configured enablement is preserved, and unchanged
plugins keep their runtime instances. JSON output includes `pluginIds`,
`restartRequired`, and the applied runtime receipt with its generation
and source digests when available. The receipt's `selectedEntries` names the files
the loader selected. CLI and tool output remind you to rebuild compiled output
after editing its source; reload does not run the build. Multiple IDs use one Gateway reload request
and one applied runtime generation. If some packages are busy, the Gateway reloads
the ready packages, lists the skipped ones in warnings, and returns only applied
IDs in `pluginIds`. Retry skipped plugins separately. Use `--wait` to keep the
whole request together. If all targets are busy, the normal drain deadline applies.
Package siblings and integrity-checked install batches stay together. Repeated IDs
are collapsed. The request supports up to 64 distinct IDs.

If the Gateway is offline, the command reports that it must be started before
reloading a plugin and exits with code 1 without changing configuration.

If startup quarantined an installed plugin, repair its files first, then reload
it. Reload checks the repaired installation even when its path hasn't changed.
A plugin that still fails verification stays unloaded.

Bundled plugins share the running Gateway's code. Reload refreshes their
registrations and returns `restartRequired: true`, even if their files have not
changed. Restart the Gateway to load updated bundled code; rebuild first for
compiled installations. Updating code embedded in an executable requires a new
executable. External plugins loaded from disk pick up their captured source changes
without restarting the Gateway. SQLite worker backends inside a captured plugin
package use that same captured source, including when the plugin supplies a
canonical file URL. Other databases sharing the worker remain open.

AOT hosts admit embedded plugins only. See
[Runtime execution profiles](https://github.com/openclaw/openclaw/blob/main/contributing/concepts/runtime-profiles.md#plugins-fetched-after-the-build).

Busy plugins admit replacement and fence new retained work on the old instance.
Existing agent runs keep their original callbacks while new runs wait for the
replacement. Before stopping services or channels, replacement waits up to
20 seconds for retained work and in-flight calls to finish. The previous generation
keeps serving during this drain, so a pending reload does not make `/readyz` fail.
Gateway status and logs show the queued work count and deadline; the command waits
for the final applied receipt. Successful publication emits `plugins.changed` and
logs the applied replacement. If work exceeds the budget, the reload fails once
and the previous generation resumes serving; unfinished runs are not forcibly
disposed. Retry `openclaw plugins reload <id>` after that work finishes, or use
`openclaw plugins reload <id> --wait` for a longer, ten-minute drain budget.
New agent runs across the Gateway wait behind either reload until it finishes
or rolls back; with `--wait`, admitted-work draining alone can delay scheduled
work for ten minutes. Later cleanup and recovery have their own deadlines.

Plugins that declare `reload.turnHandover` in their manifest don't hold the
reload for whole turns: running turns stop at their next model step and continue
on the new version, so the reload finishes in seconds. Reload status says which
plugins' turns hand over and which plugins keep turns waiting. See
[Reload-safe plugins](/plugins/sdk-runtime#reload-safe-plugins).

`--wait` keeps new runs behind the same replacement gate. Press Ctrl+C to cancel
the wait; disconnecting its Gateway request also cancels it. Before publication,
cancellation restores the previous generation when recovery succeeds, without
cancelling admitted runs. Once publication commits, cancellation does not undo it.
Service shutdown, resource cleanup, and recovery keep their existing deadlines.
`openclaw status` and `status --json` (`pluginReload`) expose the pending reload,
its drain deadline, and why new runs are waiting.
The ten-minute budget is shared across drain stages. On expiry, the reload fails
and restores the previous generation without cancelling its admitted work.
Incoming messages retain their channel's existing queue and replay
contract; this option does not add durable ingress to channels that lack it.
Run this maintenance command outside a turn that itself holds the target plugin:
waiting for that turn while it waits for reload cannot make progress. Agents can
use the `plugins` tool with `action: "reloadAndResume"` and `pluginId` instead.
This explicit handoff ends the active turn (not the conversation), lets normal
cleanup release its plugin leases, then runs the ordinary authorized reload and
wakes the same session with the result, including failures and cleanup warnings.
It requires a Gateway-hosted conversation with turn-yield support. Stop cancels
a pending handoff; it never force-releases leases or rolls back a committed reload.
The handoff is process-local: if the Gateway exits before delivery, inspect the
plugin state before retrying. Plain CLI reloads are not intercepted or deferred.

### Development: reload edited bundled code

When you work on bundled plugin code in a source checkout or a Node/Bun install,
start the Gateway with `OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS=1`. Then
`openclaw plugins reload <id>` loads the plugin's edited code from disk and returns
`restartRequired: false` with a warning. The plugin's code includes its package
directory and the compiled chunks used only by plugins, including chunks it shares
with other plugins. Chunks that core or the SDK also use keep their loaded code.
Rebuild first when
the installation loads compiled output; reload doesn't run the build.

This mode is for development only:

- It applies only to plugins named in an explicit reload. Startup, config-driven
  reloads, and setup keep using the Gateway's code. A later config-driven reload
  of the same plugin returns it to the code the Gateway started with.
- Host, SDK, and build chunks shared with core keep their loaded code. Changes to
  them still require a restart.
- JavaScript modules can't be unloaded, so each reload keeps the previous code in
  memory until the Gateway restarts.
- Standalone executables ignore the variable, and reload reports the usual
  `restartRequired: true` with a warning.

Set the variable before the Gateway starts. Without it, bundled reload behaves as
described above.

### Inspect retained references

To inspect live holders without requesting a reload, use an administrator Gateway
connection:

```bash
openclaw gateway call plugins.inspect --params '{"pluginId":"example-plugin"}' --json
```

The `runtimeRetention` field describes the selected live instance (or is `null`
when none is loaded). It includes an opaque instance ID, its current published
registry generation when available, and up to 64 live reference records. Each
record has an ID, kind, acquisition reason and time, age, cleanup state, and
host-attributed agent/session/run/service fields when available. Missing attribution
is explicitly `unknown`. Derived consumers can name their parent reference.
Gateway turn preparation attributes its leases to the run ID and the
`gateway-agent-turn` service, including before embedded execution starts.
Model catalog work (provider and native catalog lookups, catalog auth refreshes,
and native login checks) holds a plugin only while a call into it is running, and
attributes those calls to the agent ID and the `model-catalog-discovery` service,
even when an agent run started it.
The `omitted` count reports truncation. These are acquisition facts, not proof
that a holder is currently executing or exclusively owns shared resources.

Explicit work and executable consumers block the retained-work drain; idle
`custody` does not. Ordinary calls and cleanup are reported separately.
`pending` means host cleanup has started; `failed` on retained work means
physical cleanup failed without releasing the hold. Released references disappear;
this is not a history or payload capture. Read-only operators do not receive the
cross-session diagnostic field. Queued-drain and timeout logs include bounded
reference summaries without owner identifiers; correlate their instance/reference
IDs with administrator inspection. A count alone never identifies a blocking turn
or proves a plugin leak. Run reload outside a turn whose own references it must
wait for, including when using `--wait`.

Replacement requires the previous registration's resource cleanup to finish
before its successor acquires those resources. Failed cleanup can prevent
replacement and automatic recovery; inspect the reported failure before retrying.
The receipt can also include cleanup warnings. Modules and native libraries may
remain loaded after their registrations are removed.

Bundled plugins can reload while preserving their enabled or disabled policy.
Reload follows the selected bundled copy even when a dormant registry install
record remains after a source update; that record stays unchanged.
Unselected plugins keep their registrations. Changes to host or SDK code also
require a Gateway restart.
Reloading a discovered source does not create an
install record or grant permission to install, replace, or remove its files.

Reload also works with externally managed config (`OPENCLAW_CONFIG_READONLY=1`)
and in Nix mode (`OPENCLAW_NIX_MODE=1`), including config composed with `$include`.
It preserves config and installation state. If changed capabilities need new
consent, record that acceptance through the deployment owner before reloading.

Changed declared capabilities may require another review. Interactive text output
prompts for consent; `--json` never prompts. Use `--accept-capabilities` only after
reviewing the change, including when combining it with `--json`. If preparation
fails, the error reports whether a replacement was published. A failure after
publication can leave the new generation active; inspect the reported state before
retrying.
