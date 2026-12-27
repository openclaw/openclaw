---
name: local-review-draft-docs
description: Long local review drafts (journey/ledger docs): durable chunked PART writes, single merge, source-cited bullets, secret scan; publish only after owner review.
---

# Local review drafts that survive interruptions

Goal: a long local Markdown draft (training journey, learnings ledger, similar owner-review documents) that is complete, source-cited, leak-free, and still unpublished when delivered. Success: the main draft contains exactly one copy of each requested section, per-group bullet counts and source coverage are reported, a secret scan over the delivered files is clean, and nothing was pushed to any repository.

## Check real file state before writing or redoing

- Read the target file first: word count, section headings, tail. A requester's claim that a previous run "died" or its reported word count can be stale; the file may already contain the requested section. Never append a duplicate appendix/ledger because a failure was reported — verify, then extend or replace deliberately.
- After any interrupted run, resume from what exists on disk, not from the conversation's memory of progress.

## Write in durable chunks

- Build the content in a separate PART file (e.g. `learnings-ledger-PART.md`) with small appends: roughly 20-35 bullets or one to two sections per tool call. Each call leaves a usable file; a provider error mid-task loses at most the current chunk.
- On interruption, continue appending to the PART file; do not restart the document from scratch and do not rewrite earlier chunks.
- Merge once at the end: insert/replace the target section in the main draft from the PART file in a single operation, then re-check heading count and that the section appears exactly once. Keep the PART file as the working copy.
- Prefer many small calls over one giant write for documents of thousands of words; a single oversized call is the failure mode this procedure exists to avoid.

## Sourcing and coverage for ledger-type documents

- Pass ALL sources, not samples: every vault note (title/date pass plus keyword/learning-line extraction in batches, deep reads where new material appears), daily memory files, session lists (paginate to hasMore=false for counts), learned skills, and project reports/acceptance logs.
- Every bullet carries its source in parentheses (note path, memory date, skill name, session, commit). Report bullets per group and coverage as X/Y notes, Y sessions, Z memory files.
- Group thematically per the requester's list; keep their group names even when subdividing.

## Leak scan and publication boundary

- Before delivery, scan BOTH the draft and the PART file with a regex set: `eyJ[A-Za-z0-9_-]{10,}`, GitHub personal-access-token prefixes, `BEGIN … PRIVATE KEY`, hex runs ≥48, base64 runs ≥60, `sk-…`/`xox…`, password/token/api-key assignments with literal values, bearer values. Report hit counts; zero hits is the delivery condition.
- Replace any concrete secret with a location/description ("stored in /root/.secrets/…", "via protected secret input"); keep person data at network/role level.
- The draft stays local and unpublished until the owner reviews it. No GitHub/repo actions, uploads, or visibility changes unless separately ordered; language and format follow the request (e.g. English-only drafts).

## Publication after owner approval

- Finalize in place before uploading: apply the approved title/subtitle, delete every draft/status marker (verify zero occurrences remain), and add the repository's logo/header with a relative asset path computed from the destination depth — a file published at `docs/<name>.md` needs `../assets/…`, while `docs/<sub>/<name>.md` needs `../../assets/…`; copying a sibling doc's header verbatim breaks the image.
- Re-run the leak scan on the finalized file and require zero hits before any upload; a scan taken before finalization does not cover edits made during finalization.
- Publish through the Contents API as a normal commit (no force), then verify beyond the commit SHA: raw fetch of the published path returns 200 with the expected title and sections, and the rendered page (DOM outline or screenshot) shows header, logo and every section. For a README "link at the top" requirement, confirm in the rendered DOM that the link paragraph precedes the first body section, not merely that the line exists in raw text.
