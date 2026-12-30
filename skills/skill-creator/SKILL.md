---
name: skill-creator
description: "Author or review AgentSkills: create, repair, validate, or restructure SKILL.md files and bundled resources."
metadata: { "openclaw": { "sandboxRuntime": "node" } }
---

# Skill Creator

## Workflow

For review or validation only, inspect the existing contract and resources, run the applicable checks in step 5, and report findings without creating a proposal or editing files.

1. Establish the contract.
   - Read the existing skill and its resources, or collect concrete requests for a new skill.
   - Separate actual workflow branches from synonyms for the same branch.
   - **Done when:** every branch has a concrete trigger, expected outcome, and persistence target.

2. Choose invocation.
   - Model-discoverable: write a model-facing `description`; omit `disable-model-invocation`.
   - Manual-only: set `disable-model-invocation: true`; write a human-facing summary.
   - Direct tool command: add `command-dispatch: tool`, `command-tool`, and `command-arg-mode` only when the command bypasses the model.
   - **Done when:** frontmatter matches how the skill will actually be reached.

3. Structure the skill.
   - Map shared ordered procedure to `SKILL.md`; end every step with a checkable completion criterion and finish with verification.
   - Keep routing conditions in `description`; start the body with execution.
   - Map branch-only detail to `references/`, repeatable helpers to `scripts/`, output resources to `assets/`, and optional UI metadata to `agents/`.
   - **Done when:** every planned resource has one purpose and a direct pointer from `SKILL.md`.

4. Draft and persist.
   - Live workspace skill: use `skill_workshop` to create or revise a pending proposal; keep live files unchanged until apply.
   - Repository-owned skill source: use the repository's normal edit and review workflow.
   - **Done when:** the proposal or source diff implements every branch from step 1 and contains every resource from step 3.

5. Validate with an available runtime.
   - Run `node "{baseDir}/scripts/skill-creator.mjs" validate <skill-directory>` and execute every touched helper's focused test.
   - For a Bun-only installation, run `bun "{baseDir}/scripts/skill-creator.mjs" validate <skill-directory>`; use `bun` for packaging too.
   - With the normal compiled OpenClaw executable on Linux or macOS, run `BUN_BE_BUN=1 openclaw --no-install "{baseDir}/scripts/skill-creator.mjs" validate <skill-directory>`; replace `validate` with `package` for packaging. A trimmed AOT build requires a separate full Node or Bun runtime.
   - **Done when:** frontmatter passes, resource pointers resolve, and every touched helper passes its focused test.

For a requested distributable archive, run `node "{baseDir}/scripts/skill-creator.mjs" package <skill-directory> [output-directory]` and check the resulting `.skill` file.

## Frontmatter

Required: `name`, `description`. Both must be YAML strings. Quote values such as `yes`, `on` or `123` when they are text.

If an older validator accepted an unquoted description containing `: `, quote the whole value (for example, `description: "Summarize reports: include key changes"`) or use a `|` block scalar. Validation now uses the same typed YAML rules on every machine, without the old dependency-dependent fallback.

If `!!binary` metadata fails validation, encode the original bytes again with standard Base64. Older Python validators could stop decoding at the first padding and ignore trailing data.

OpenClaw also supports `metadata`, `homepage`, `license`, `allowed-tools`, `user-invocable`, `disable-model-invocation`, `command-dispatch`, `command-tool`, and `command-arg-mode`. Add optional fields only when they change runtime behavior or discovery.
