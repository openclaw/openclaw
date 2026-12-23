# Plugin compatibility registry

For maintainers. The public page is [Plugin compatibility](https://docs.openclaw.ai/plugins/compatibility).

## Compatibility registry

Plugin compatibility contracts are tracked in the core registry at
`src/plugins/compat/registry.ts`. Each record has:

- a stable compatibility code
- status: `active`, `deprecated`, `removal-pending`, or `removed`
- owner: `sdk`, `config`, `setup`, `channel`, `provider`, `plugin-execution`,
  `agent-runtime`, or `core`
- deprecation and warning start dates when applicable
- an exact `removeAfter` date or named `removalGate` once the owning maintainer
  approves it; a record with neither remains ineligible for removal
- replacement guidance
- docs and diagnostic references for the old and new behavior

The registry is the source for maintainer planning and deprecated SDK import
notices. If a plugin-facing behavior changes, add or update the
compatibility record in the same change that adds the adapter.

Doctor repair and migration compatibility is tracked separately at
`src/commands/doctor/shared/deprecation-compat.ts`. Those records cover old
config shapes, install-ledger layouts, and repair shims that may need to
stay available after the runtime compatibility path is removed.

Every doctor compatibility record declares `introduced` and `removeAfter`.
The `pnpm check:doctor-deprecation-registry` guard fails when a record is still
`deprecated` on or after `removeAfter`; maintainers must either remove it after
supported-upgrade proof or move it to `removal-pending` with a documented
blocker. `removal-pending` records do not fail the date guard, but remain in the
explicit review queue until their upgrade conditions are met. When a pending
review is due and its notes are empty, the guard prints an advisory. Record
which supported release can still write the old format or which upgrade path
still needs the migration. A review date alone never authorizes removal.

A maintainer-approved doctor deadline renewal preserves the original date as
`previousRemoveAfter`, records the approval date as `renewedAt`, and sets a new
`removeAfter` no more than three months later. Renewal changes review timing
only; it does not change runtime compatibility, config handling, migration
behavior, or lifecycle status. On August 29, 2026, all 44 current doctor
records were renewed through November 29, 2026.

Release sweeps should check both registries. Do not delete a doctor
migration just because the matching runtime or config compatibility record
expired; first verify there is no supported upgrade path that still needs
the repair. Revalidate each replacement annotation during release planning
too, since plugin ownership and config footprint can change as providers
and channels move out of core.

## Observed SDK usage

OpenClaw records deprecated SDK subpaths when a plugin imports them and
deprecated members when the plugin calls them. Importing a supported module
does not flag its unused deprecated members. Observations stay in memory,
once per plugin and API per Gateway process; they do not add database work.

The Control UI plugin list shows an informational row with the announced
retirement date, when available, and a link to the
[migration guide](https://docs.openclaw.ai/plugins/sdk-migration/how-to-migrate). Plugin details list
the observed APIs and their replacements. The notice does not change plugin
health or prevent the plugin from running. Existing plugin inspection,
Doctor, status, and setup compatibility reports also include observations
made in their process.

This is usage detection, not an exhaustive source audit: unexecuted imports
and calls are not reported. After updating a plugin, restart the Gateway to
clear previous observations and collect its current usage.

## Deprecation policy

OpenClaw should not remove a documented plugin contract in the same release
that introduces its replacement. Migration sequence:

1. Add the new contract.
2. Keep the old behavior wired through a named compatibility adapter.
3. Emit diagnostics or warnings when plugin authors can act.
4. Document the replacement and timeline.
5. Test both old and new paths.
6. Wait through the announced migration window.
7. Remove only with explicit maintainer approval for a later ordinary stable release.

Deprecated records must include a warning start date, replacement, docs link,
and either a final removal date or an explicitly approved removal gate.
The `stable-deprecation-period` gate records preparation for removal in a later
ordinary stable release. It does not set a deadline or authorize removal.
Once the owner approves a window, replace that gate with the final compatibility
day in `removeAfter`. Beta releases do not satisfy the shipped replacement or
deprecation requirement.

Deprecated synchronous SQLite-backed Plugin SDK members remain compatible
through **December 31, 2026** (`removeAfter: 2026-12-31`). Removal ships in the
**first January 2027 stable release**, without an SDK major. The next stable
release announces this window with actionable warnings and the
[complete async migration guide](https://docs.openclaw.ai/plugins/sdk-migration/sqlite-async).
This preparation removes no public member. Existing asynchronous APIs, prepared
SQL-free overloads, worker-local SQLite primitives, and explicit offline
maintenance contracts remain supported.

The announced warning-to-removal window should be no more than three months.
That bound is not an automatic expiry: a source annotation, elapsed registry
date, or undated gate cannot substitute for shipped diagnostics, migration
instructions, supported-reader checks, and the announced window. The
[removal timeline](https://docs.openclaw.ai/plugins/sdk-migration/removal-timeline) describes the
additional shipped-surface gate. Other compatibility families retain their own
dates or ordinary stable release gates; the SQLite cutoff does not reschedule
them. Do not add an
open-ended removal window without an approved gate unless maintainers explicitly
decide it is permanent compatibility and mark it `active` instead.

## Maintainer acceptance lane

Use Crabbox-backed Blacksmith Testbox for the installable-package acceptance
lane when validating the external inspector against OpenClaw plugin
packages. Run it from a clean OpenClaw checkout after the package is built:

```sh
pnpm crabbox:run -- --provider blacksmith-testbox --timing-json --shell -- "pnpm install && pnpm build && npm exec --yes @openclaw/plugin-inspector@0.1.0 -- ./extensions/telegram --json"
pnpm crabbox:run -- --provider blacksmith-testbox --timing-json --shell -- "npm exec --yes @openclaw/plugin-inspector@0.1.0 -- ./extensions/discord --json"
pnpm crabbox:run -- --provider blacksmith-testbox --timing-json --shell -- "npm exec --yes @openclaw/plugin-inspector@0.1.0 -- <clawhub-plugin-dir> --json"
```

Keep this lane opt-in for maintainers, since it installs an external npm
package and may inspect plugin packages cloned outside the repo. The local
repo guards cover the SDK export map, compatibility registry metadata,
deprecated SDK-import burn-down, and bundled extension import boundaries;
Testbox inspector proof covers the package as external plugin authors
consume it.
