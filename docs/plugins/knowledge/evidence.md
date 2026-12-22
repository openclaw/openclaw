---
summary: "How Knowledge retains original source files, identifies sources, cites passages, and reconciles page evidence"
read_when:
  - You are attaching original documents, transcripts, or media to Knowledge records
  - You need to know where Knowledge stores evidence files and how they are verified
  - You are migrating or replacing the evidence set on a Knowledge page
title: "Knowledge evidence files"
sidebarTitle: "Evidence files"
---

How Knowledge keeps original sources and cites them. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

Knowledge keeps the original file of each source. A descriptor records its path, SHA-256
hash, origin attribution, and optional filename, media type, and size. Records cite a source by descriptor ID, optionally with an
inclusive line range, an exact quote, or a citation-specific attribution.

There is no limit on the number or length of sources. Pages may omit evidence; claims and
relationships require it.

## Upload and download

For a file already in the agent's workspace, prefer `knowledge_attach_file`. Supply
`filePath`, its SHA-256 as `sha256`, a fresh request UUID, filename, attribution, and
`expectedVaultId`. After an interruption, retry with identical arguments and an unchanged
file.

It accepts only regular files inside the workspace, not symbolic links, hardlinks, or
sandbox paths. Remote and sandbox clients must pass file contents to `knowledge_attach` in
code, not have the model write out the base64.

`knowledge_attach` uploads bytes in sequential chunks of at most 48 KiB decoded,
with the same request UUID, filename, media type, and attribution in every call.

- Retry identical chunks after an interruption.
- The final chunk installs the complete original at
  `<partition>/artifacts/<requestId>/<filename>` without overwriting an existing
  file.
- Uploading does not publish a page. Append the returned evidence with
  `knowledge_save_page` `attachments`; revision checks still apply.
- Uploaded originals are never deleted automatically, even if the page save fails.

`knowledge_attachment` returns original bytes in chunks of at most 32 KiB
decoded; follow `nextOffset`. Downloads require a matching reference and hash on
a record in the authorized partition.

Knowledge keeps PDFs and media but does not extract text, run OCR, or transcribe.
Download originals in the Control UI from **File details → Retained originals**.

## Source identity

Descriptors live at `<partition>/artifacts/sources/<id>.json`. The same file from two
origins counts as two sources. A changed or redacted file needs a new descriptor.

```yaml
evidence:
  - source: <64-character-descriptor-id>
    start_line: 12
    end_line: 18
    attribution: Speaker attribution for this passage
```

A citation's `attribution` overrides the source attribution for that passage
only. Copying a record does not copy its source.

Removing a citation never deletes a descriptor or original.

## Git and large files

Non-media originals below 100 MiB are committed to the store's
[local history](/plugins/knowledge/local-history). Media and larger originals stay in the
vault but not in Git. Back up the vault directory and `state.sqlite`, not only Git.

## Reconcile or migrate page evidence

`knowledge_reconcile_evidence` changes one record's evidence representation or
replaces an active page's current evidence set. It needs the exact vault,
ontology fingerprint, revision, and hash, a request UUID, and a reason. Read the
complete page, its Timeline, annotations, and relevant source passages first.

1. Run with `dryRun: true` and choose `representation: "compact"` or
   `"expanded"`. Omit `evidence` for a representation-only migration. Review the
   byte and association counts; a preview publishes nothing.
2. To replace an active page's support, supply the reviewed complete `evidence`
   set. Keep support for historical Timeline statements as well as current
   State. Annotation evidence stays attached automatically. Do not remove a
   source only because the prose no longer mentions it.
3. Apply with `dryRun: false` and the same values. Only the page's evidence changes.
4. Read the result back and verify evidence, revision, and hash.

Claims and relationships change support through
[corrections](/plugins/knowledge/corrections) or `knowledge_annotate`, not this
tool.
