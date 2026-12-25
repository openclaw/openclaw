---
summary: "Database-first state, schema version contracts, guarded updates, release channels, and the maturity scorecard"
title: "Versioned state, guarded upgrades"
read_when:
  - You need to know whether an OpenClaw upgrade can break your on-disk state
  - You are choosing between the stable, extended-stable, beta, and dev channels
  - You are assessing per-surface readiness before deploying
---

OpenClaw keeps runtime state in SQLite: one shared database and one per agent ([database schemas](/reference/database-schemas)). Several checks protect it during upgrades:

- A build refuses to open a database newer than itself.
- [`openclaw update`](/cli/update) refuses a target version that cannot read your current databases. It cannot check older packages that carry no schema information.
- [`openclaw doctor --fix`](/cli/doctor) runs file-to-SQLite migrations and records each one.
- [Backups](/cli/backup) check SQLite snapshots for integrity. Restore never overwrites your live state in place.
- After a restart or crash, [restart recovery](/gateway/restart-recovery) continues interrupted conversations once. After repeated crashes, the Gateway stays reachable but does not start channels automatically.

Releases come through four channels: stable, extended-stable, beta, and dev ([development channels](/install/development-channels)). Extended-stable is the conservative choice, and it never falls back to `latest`. Published npm versions cannot change. Releases carry npm provenance and Sigstore attestations under the OpenClaw Foundation identity.

Per-surface readiness is published. The [maturity scorecard](/maturity/scorecard) grades each part of OpenClaw across its [capability areas](/maturity/taxonomy) and shows its long-term-support status.
