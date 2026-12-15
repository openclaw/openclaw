---
name: knowledge-source-ingest
description: Incrementally ingest enumerable external sources into Knowledge with canonical source identity, retained snapshot manifests, overlap-aware diffing, and reconciliation of changed or deleted items. Includes a generic manifest tool, a read-only Discrawl adapter, a Slack read normalizer, a Notion read normalizer, and a read-only Gmail reader (through the Composio CLI) with its normalizer.
---

# Source Ingest Skill

Use this for bounded collections such as chat channels, issue streams, feeds, or
mailboxes where later runs can overlap prior coverage. Read
[setup](references/setup.md), [sources](references/sources.md) and the
[manifest protocol](references/source-manifest.md) first; read
[publish](references/publish.md) before writing the source pages,
[recovery](references/recovery.md) for any uncertain write and
[verify](references/verify.md) for readback. Don't reread them after compaction
unless you are about to use them. After acquisition, route
documents and conversations through `knowledge-ingest`, which uses
`knowledge-entities` for entity enrichment. Route meetings through
`knowledge-meeting-ingest`. This skill owns source identity and coverage; the
ingestion workflows turn the retained content into useful connected knowledge.
For creating recurring ingestion jobs, use `knowledge-automation` first.

## Contract

- Resolve a stable provider/source key before reading content. Display names are labels, never identity.
- Maintain one canonical `source` page with `source_role: canonical`, `provider`, and `source_key`. Reuse it on every run.
- For each bounded observation, preserve the generated manifest as an attachment on a `source` page with `source_role: snapshot`, exact coverage, observation time, manifest hash, count, completeness, watermark, and dependency on the canonical source page.
- Manifests retain stable item IDs and content hashes, not source text. Preserve original/exported content separately as evidence where authorized.
- Query prior snapshot pages for the same provider/source key before planning. Download their manifests, verify attachment hashes, and pass all overlapping snapshots to the planner. Do not rely on conversation memory.
- Reuse unchanged source bytes and existing records. Continue previously omitted enrichment from those retained sources when requested; an unchanged manifest does not mean entity enrichment already happened. Ingest added items. Reconcile changed items against existing pages/claims. Treat deletion as observed source state, not permission to erase Knowledge; correct or withdraw only when the evidence warrants it.
- A complete snapshot can establish absence inside its exact coverage. Partial or unknown snapshots cannot; unresolved missing IDs remain unresolved.

## Procedure

1. Inspect `knowledge_status` and `knowledge_ontology` for the intended vault scope and the `source` fields, then search Knowledge for the canonical source and prior snapshots by provider/source key. If an owner-private ingestion unexpectedly resolves to a conversation scope or an empty vault after a restart, stop before writing and restore the intended authorized scope; never infer that prior coverage is absent from the wrong scope.
2. Acquire a bounded export with an approved reader. For Slack, call the native `message` tool's `read` action with `output: "file"` and normalize the returned file with `scripts/slack-read-normalize.mjs`; never reconstruct source JSON from displayed text. For Notion, read with one Notion connection's tools (the Notion plugin's, unless a scribe's prompt names another) and normalize the saved results with `scripts/notion-read-normalize.mjs`. For Gmail, read only with `scripts/gmail-read.mjs`, which runs only read-only Composio Gmail tools, and normalize each thread with `scripts/gmail-normalize.mjs messages`. For Discrawl, run `scripts/discrawl-normalize.mjs` with its configured read-only archive, exact channel ID when known, and `[since,before)` RFC3339 bounds. The normalized payload includes stable author IDs plus archive-observed display fields. Preserve the raw JSONL, and create a separate line-stable readable transcript when human review or line citations are needed.
3. Generate a deterministic manifest with `scripts/source-manifest.mjs snapshot`. Attach it before publishing the snapshot page; record the returned SHA-256.
4. Download all overlapping prior manifests and run `scripts/source-manifest.mjs plan`. Inspect covered/uncovered intervals and the added/changed/deleted/unchanged/unresolved lists.
5. Test 3–5 substantive items or discussions, then ingest through `knowledge-ingest` (or `knowledge-meeting-ingest` for meetings). For chat, group related messages with their reply context; use `knowledge-entities` to enrich relevant people, companies, projects and concepts from their contributions. Carry supported developments into the State of the most specific existing page, rewritten in place, plus dated claims and source notes; not only a channel digest, and never a section per run or per channel. Use stable external IDs in source citations and the retained snapshot as a dependency. Reuse its originals rather than uploading one copy per discussion.
6. Publish or update derived records, then publish the snapshot page. A snapshot is `complete` only when acquisition and manifest creation covered the declared interval; derived extraction may still be partial and must be reported as such.
7. Read back the canonical page, snapshot page, attachment, derived records, and source-dependent connections. Verify hashes and exact coverage.

## Discrawl example

    node scripts/discrawl-normalize.mjs --config /approved/discrawl.yaml \
      --channel 1234567890 --since 2026-09-21T00:00:00-07:00 \
      --before 2026-09-28T00:00:00-07:00 --output messages.jsonl
    node scripts/source-manifest.mjs snapshot --provider discord \
      --source-key discord:GUILD_ID:1234567890 \
      --coverage-start 2026-09-21T00:00:00-07:00 \
      --coverage-end 2026-09-28T00:00:00-07:00 \
      --input messages.jsonl --output manifest.jsonl.gz --summary snapshot.json
    node scripts/source-manifest.mjs plan --current manifest.jsonl.gz \
      --previous prior-1.jsonl.gz --previous prior-2.jsonl.gz --output plan.json

## Slack example

Call `message` with `action: "read"`, `channel: "slack"`, the target channel,
`readAs: "bot"` (or `"user"` only when authorized), and `output: "file"`.
Use the returned `path` directly as `--input`; a thread read also passes
`threadId`. The tool captures the complete structured result, including
pagination, profiles and exact timestamp strings. Do not rewrite these files.
If capture fails, stop before manifests or uploads. For example, with the
returned history and thread paths:

    node scripts/slack-read-normalize.mjs --team T0123 --channel C0456 \
      --input /path/from/history-call.log --input /path/from/thread-call.log --output messages.jsonl
    node scripts/source-manifest.mjs snapshot --provider slack \
      --source-key slack:T0123/C0456 --completeness partial ...

Do not include credentials, archive paths, or raw private content in Knowledge page prose. No scheduler, connector daemon, or plugin-owned ingestion job is created; the skill and scripts support an authorized agent-run workflow.

## Gmail example

    node scripts/gmail-read.mjs check
    node scripts/gmail-read.mjs threads --id 18c0ffee0001 --output-dir threads
    node scripts/gmail-normalize.mjs messages --account owner@example.com \
      --input threads/18c0ffee0001.json --output messages.jsonl
    node scripts/source-manifest.mjs snapshot --provider gmail \
      --source-key gmail:owner@example.com/18c0ffee0001 --completeness complete ...

## Notion example

Save each `notion-search` and `notion-fetch` result, then:

    node scripts/notion-read-normalize.mjs candidates --coverage edited \
      --from 2026-09-19 --through 2026-09-30 --dir listing-1 \
      --changed-after 2026-09-20T00:00:00+02:00
    node scripts/notion-read-normalize.mjs page --input fetch-1.json \
      --output 3f1c9a52-7d4e-4b8a-9c21-5e6f7a8b9c0d.md --rows rows.jsonl \
      --edited 2026-09-27T08:15Z
    node scripts/source-manifest.mjs snapshot --provider notion \
      --source-key notion:0b7e4d21-93a6-4c58-8f12-6a0d3e9b5c47 --completeness partial ...

## Scribe runs

The **Learn from Mail**, **Learn from Notion** and **Learn from Slack** scribes
run this skill unattended. Their prompts check access, set up any automation and list their
settings. Do not ask questions.

### Learn from Mail

Task: triage and ingest the Gmail threads in the settings. Follow
[Learn from Mail](references/scribe-runs.md#learn-from-mail).

### Learn from Notion

Task: ingest the Notion pages in the settings. Follow
[Learn from Notion](references/scribe-runs.md#learn-from-notion).

### Learn from Slack

Task: ingest the Slack channels in the settings. Follow
[Learn from Slack](references/scribe-runs.md#learn-from-slack).
