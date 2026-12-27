---
name: borg-backup-coverage-audit
description: When auditing Borg backup coverage or validating a backup, inspect archive contents read-only, isolate restores, and report verified scope and gaps.
---

# Borg backup coverage audit

1. Identify the exact source files, backup plans, repositories, and candidate archives from their native interfaces, because successful job status alone does not establish coverage.
2. Inspect candidate archive paths read-only with Borg's archive-list command and record the archive timestamp, repository, and exact matching paths; distinguish a path search from content or recoverability validation.
3. For live SQLite data, do not treat a filesystem copy during service writes as a consistent backup; use the application's supported online snapshot API, verify the snapshot with the native integrity check, and only then test restoration in isolation.
4. If comparing parallel backup destinations, report each independently and preserve all plan, lock, archive, service, and retention state, because coverage evidence does not authorize operational changes.
5. Validate recoverability only by restoring a named archive into an isolated temporary destination, then run the application's native integrity check and remove only that temporary restore after verification.
6. Report confirmed coverage, exclusions or absent files, what remains unverified, and the smallest safe next check; never claim database inclusion or restore success without corresponding evidence.
