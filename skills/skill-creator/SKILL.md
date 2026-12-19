---
name: skill-creator
description: "Author or review AgentSkills: create, repair, validate, or restructure SKILL.md files and bundled resources."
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
   - Learned Workshop skill: use `skill_workshop` `create`, or `view` then `patch` for an existing skill. Changes are versioned and published immediately; there is no pending proposal or apply step.
   - Undo a learned-skill edit with `restore`; omit `version` to restore the newest saved version. Use `archive` to undo a new skill's creation.
   - Repository/workspace-owned skill source: edit ordinary files directly using the repository or workspace's normal edit and review workflow; never use `skill_workshop` for these files.
   - **Done when:** the saved learned skill or source diff implements every branch from step 1 and contains every resource from step 3.

5. Validate with Python 3. Substitute `py -3` on Windows or `python` if it runs Python 3.
   - Run `python3 "{baseDir}/scripts/quick_validate.py" <skill-directory>` and execute every touched helper's focused test.
   - **Done when:** frontmatter passes, resource pointers resolve, and every touched helper passes its focused test.

For a requested distributable archive, run `python3 "{baseDir}/scripts/package_skill.py" <skill-directory> [output-directory]` and check the resulting `.skill` file.

## Frontmatter

Required: `name`, `description`.

OpenClaw also supports `metadata`, `homepage`, `license`, `allowed-tools`, `user-invocable`, `disable-model-invocation`, `command-dispatch`, `command-tool`, and `command-arg-mode`. Add optional fields only when they change runtime behavior or discovery.
