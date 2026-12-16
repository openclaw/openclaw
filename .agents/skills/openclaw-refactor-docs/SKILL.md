---
name: openclaw-refactor-docs
description: Refactor an existing OpenClaw docs page with source-audited preservation, restructuring, and verification.
---

# OpenClaw Refactor Docs

## Overview

Rewrite, shorten, reorganize, or split an existing docs page without losing verified behavior.

## Inputs

Identify the page (for example, `docs/plugins/codex-harness.md`). Ask one concise question only if the target is missing or ambiguous. Use any supplied goals, page type, source files, schemas, commands, tests, specs, or PRs.

## Working Contract

Keep the common path usable end to end. Account for every fact, even when moving detail off the page. Never infer defaults, permissions, policy, timing, or safety from names or intent.

## Workflow

### 1. Load the doc standard

Read `../openclaw-writing/SKILL.md` first. Run `pnpm docs:list` when available. Read the target and only relevant entry points, references, and related pages.

### 2. Classify the page

Choose one main job using `../openclaw-writing/references/docs-pages.md`. Route exhaustive contracts to reference pages, symptoms to troubleshooting, and distracting setup workflows to guides. Keep essential decisions, safe setup, verification, and common failures on the main path.

### 3. Preserve and audit existing facts

Create a working inventory from the old page before rewriting. Include:

- Config fields, flags, commands, slash commands, env vars, defaults, enums,
  nullable values, and constraints.
- Precedence rules, fallback behavior, caps, limits, rate limits, timeouts,
  lifecycle states, queueing behavior, and compatibility rules.
- Auth, permission, approval, sandbox, safety, privacy, and destructive-action
  behavior.
- Setup requirements, supported versions, dependencies, operating systems,
  credentials, and account requirements.
- Error messages, troubleshooting symptoms, diagnostics, and recovery steps.
- Examples, expected output, command routing tables, and cross-links.

Mark each fact **keep**, **move** (name an existing or new destination), or **delete** (current source proves it obsolete or out of scope).

### 4. Find source of truth

Use the nearest authoritative source for each behavior-sensitive claim:

- Public schema, plugin manifest, generated config docs, or exported types for
  config fields.
- CLI implementation, slash-command handlers, help text, and command tests for
  commands and flags.
- Runtime source and tests for lifecycle, queueing, permission, fallback,
  timeout, and provider behavior.
- Protocol docs, SDK facades, and contract tests for APIs and plugin surfaces.
- Existing docs only as secondary evidence unless the target is purely
  conceptual.

If a page promises a reference, compare its tables against the schema,
manifest, CLI help, generated docs, or exported types. Missing public fields,
defaults, precedence rules, caps, or side effects are correctness bugs.

### 5. Plan moved material

Before editing, choose one canonical destination per contract. Record the page and section. For new pages, specify type, slug, title, frontmatter summary, and `read_when` hints. Summarize and link at the decision point.

### 6. Rewrite

Apply the writing standard in order: first-screen purpose and outcome, recommended path, alternatives, symptom-based troubleshooting, related concepts, guides, references, diagnostics, and tools. Keep concise tables that route readers to commands, config paths, harnesses, plugins, providers, or references.

Add `doc-schema-version: 1` to the YAML frontmatter of every docs page that the
refactor migrates, creates, or materially rewrites. Apply it only to docs page
files, not `docs.json` or other non-page metadata. If a
migrated page is generated, update the generator so regeneration preserves the
marker instead of hand-editing generated output.

Do not leave placeholders such as "TODO", "TBD", or "see docs" unless the user
explicitly asks for a draft.

### 7. Compare old and new

Reconcile the inventory against the final pages. Walk the 80/20 path end to end, follow links to moved details, and check reference completeness and stable, searchable, action-oriented headings.

### 8. Verify

Run the smallest reliable docs checks for the touched surface:

- `pnpm docs:list`
- `git diff --check -- <touched-files>`
- Targeted `pnpm exec oxfmt --check --threads=1 <touched-files>`
- `pnpm docs:check-mdx`
- `pnpm docs:check-links`
- Generated-doc checks when schemas, generated config docs, API docs, or
  generated baselines are touched

Run page commands and examples when feasible. Preserve unverified claims and report missing evidence.

## Final Report

Lead with remaining risks, if any. Summarize changes, destinations, reasons for removals, authoritative evidence, checks run, and unrelated failures.
