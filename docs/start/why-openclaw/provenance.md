---
summary: "Memory origin classes, trust gating, deletion boundaries, and the audit ledger's recorded non-claims"
title: "Provenance"
read_when:
  - You need to know what OpenClaw records and what it deliberately does not
  - You are assessing memory poisoning and deletion guarantees
  - You need the documented limits of forgetting and audit coverage
---

The default OpenClaw memory backend keeps Markdown artifacts plus a SQLite index and metadata ([memory architecture](/concepts/memory-architecture)). Each indexed chunk carries an origin class (`owner`, `agent`, `untrusted`, `system`) stored outside the prose. Recalled text cannot raise its own trust level, and classification never defaults to `owner`. After a network-sourced tool result, every later assistant message in that turn counts as `untrusted` for memory. This does not make memory immune to every poisoning attack. Recall across conversations never reads from or writes to groups and channels ([active memory](/concepts/active-memory)).

[`openclaw memory forget`](/cli/memory) purges attributable entries, exact diary quotations, index rows, vectors, embedding caches, and rewrite backups. It then blocks reingestion of the selected sessions with durable forgotten-session records. A participant selector selects whole sessions involving that participant, not only their messages. Direct edits, untracked memories and paraphrases, original transcripts, other agents' stores, exports, and external copies need separate review. A later conversation, a direct file write, or another memory plugin can bring the same information back. Forgetting is not a guarantee of physical erasure or regulatory compliance ([deletion boundaries](/concepts/memory-provenance#what-deletion-does-not-cover)).

The [audit ledger](/gateway/audit) stores identity, ordering, action, and outcome codes. It never stores prompts, bodies, arguments, or filenames. Queries cover the last 30 days, up to a row limit. A missing row proves nothing, and a success row is not proof of authorization. [OpenTelemetry](/gateway/opentelemetry) can export diagnostics to your SIEM. Both can lose data, so neither is a compliance archive.

Many channels keep inbound events that repeatedly fail in a [dead-letter queue](/cli/channels) that you can inspect and resubmit. IMAP triggers do not.

To review the design yourself, start with the [threat model mapped to MITRE ATLAS](/security/THREAT-MODEL-ATLAS), the claims and limits of the [TLA+ models](/security/formal-verification), and the public [maturity scorecard](/maturity/scorecard).
