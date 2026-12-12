---
summary: "Bundled Dreaming retirement and the one-time choice for generated output"
title: "Dreaming retirement"
read_when:
  - You used Dreaming before upgrading
  - Doctor asks what to do with generated Dreaming output
---

# Dreaming retirement

Dreaming is no longer included in stock OpenClaw. Fresh installs have no
Dreaming runtime, automatic sweep, slash command, phase CLI, or settings page.
Upgrading does not install a replacement plugin or keep a legacy execution path.

Memory search, ordinary memory files, session backfill, original transcripts,
and memories already promoted to `MEMORY.md` remain available.

## Upgrade

Startup and `openclaw doctor --fix` retire recognizable Dreaming-owned
automation jobs through the existing backed-up migration flow. User-created
jobs and jobs whose generated payload was replaced with an authored prompt
stay unchanged. Doctor reports those ambiguous jobs for manual review.

Startup and Doctor remove `dreaming` settings from the bundled `memory-core` and
`memory-lancedb` plugin configurations. It preserves other settings and does
not modify separately installed plugins.

## Choose what to do with output

Run `openclaw doctor` interactively. For each affected workspace, Doctor lists
the generated output and offers one choice:

- **Keep:** leave the output where it is and stop asking.
- **Export:** move marked generated sections into
  `retired-dreaming-output/` in that workspace, removing those originals.
  The export is yours to keep and does not expire.
- **Discard:** remove marked generated sections.

No choice is made during an unattended update. Output remains untouched until
you choose. Unaffected workspaces create no export. A completed choice is recorded
in existing plugin state; later Doctor runs and upgrades do not create another
archive or ask again for that output. Older choices that covered only `DREAMS.md`,
`dreams.md`, and daily notes do not suppress a first choice for newly recognized
phase reports or distinct mixed-case root files;
previously settled or kept files are not offered again.

Cleanup preserves text outside phase markers, entire diary sections, original
transcripts, and `MEMORY.md`. Diary fences surround editable entries, so they do
not prove ownership of annotations inside them. Unmarked phase reports also stay
in place because they can contain user additions; a generated-looking heading
does not make an entire file disposable. Marked phase sections in
`memory/dreaming/{light,rem,deep}/` follow the same rules; a report containing only
those sections is removed after Export or Discard. Filenames retain their on-disk
casing, and aliases of the same file are offered only once.

Doctor also removes empty retired Dreaming directories, including `memory/.dreams/`
and `.openclaw-repair/dreaming/`. Nonempty repair artifacts remain untouched because
they may contain original user notes. Interrupted exports reuse the same
destination; a conflicting existing export is reported rather than overwritten.
If a source changes during export, Doctor preserves that file and asks you to
rerun after finishing your edits.

## What remains

`openclaw memory status`, `index`, `reset`, `search`, `forget`, and
`session-backfill` remain. Backfill keeps its existing stored progress and
output; it does not start a Dreaming sweep. Doctor removes only the unused
`dreaming-daily-ingestion` and `dreaming-daily-provenance` state namespaces after a
verified database backup. Session-ingestion progress, memory backups used by
`memory forget`, host events, cron receipts, and archived transcripts remain.
Historical generated-transcript
filters remain so generated prose does not become ordinary recalled evidence.
