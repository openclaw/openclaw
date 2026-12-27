---
name: workspace-identity-bootstrap
description: When initializing or correcting OpenClaw identity, align workspace identity files, Gateway display name, durable directives, and visible label.
---

1. Resolve the active workspace from runtime context and read `IDENTITY.md`, `SOUL.md`, and `USER.md` before changing them, because setup paths vary and existing profile data must be preserved.
2. For a new identity, ask only for choices not already established in durable directives; for Sven's established assistant identity use the full name `Clowy von OpenClaw`, short form `Clowy`, vibe `ruhig, lösungsorientiert`, and emoji `🐾` unless Sven explicitly changes them.
3. Update `IDENTITY.md` with the canonical full name, AI-assistant creature, vibe, emoji, and retain the existing avatar field; update `SOUL.md` only for an explicitly chosen persona change, because identity and persona have separate roles.
4. Record stable naming preferences as imperative, dated directives in `USER.md`; never bulk-rename historical transcripts or session logs, because they are evidence of past conversation.
5. If the user-visible chat placeholder or agent label must match, use the OpenClaw Gateway config tool to set only `agents.entries.main.identity.name` to `Clowy`; read that exact config path back and check the UI label, because workspace files do not automatically update Gateway identity metadata.
6. Verify active files and links with targeted search; exclude historical transcript/dream-corpus paths and retain old asset filenames unless the asset is deliberately renamed and every reference is checked.
7. For a first-time workspace initialization only, inspect `openclaw onboard recommendations --json` and complete applicable recommendations; do not rerun onboarding for a simple rename.
8. Inspect repository status before committing; commit or publish identity files only when the workspace is tracked and the user/request policy calls for it.
9. Confirm the full/short name, changed locations, and any UI verification or blocker concisely.
