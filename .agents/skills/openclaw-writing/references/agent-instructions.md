# Agent instruction files

Reference for `AGENTS.md` files, skills, and review prompts. The reader is a model that runs the document again on every task, so the aim is that it takes the same process each time.

## Instruction rules

These are the repository's rules for adding a rule.

- Cite the PR, issue or commit that motivated a new rule in the PR body, not in the instructions. Keep the rule and any failure rationale that helps the reader act. No incident, no rule.
- A new rule passes the deletion test: without it, a senior engineer does the wrong thing.
- A rule has no "unless security, data or money" exception. Name the exact failure.
- A proof or test demand names the real input and the wrong result. For a speculative race, ask only for the failure mode and its likelihood.
- A rule added in one layer deletes its looser and stricter copies in the other layers in the same PR.

## Where a rule lives

- Each rule has one owner: the nearest scoped `AGENTS.md` or the skill for that work. Other files point to it.
- The root `AGENTS.md` stays under 20,000 characters, the size OpenClaw loads whole. A long rule goes in the owning guide, and the root keeps a one-line pointer. Count with `wc -m AGENTS.md`.
- Read the root and the nearest scoped `AGENTS.md` before editing either, and write down any instruction that conflicts with yours.
- Name real commands and real paths, and confirm that each one exists.

## Where lessons live

A lesson is something the run taught you that the next run would otherwise relearn the hard way: a trap, a wrong assumption, a step that only works in one order. It is not a rule, because it belongs to one task, and it is not an incident, because it is not yet worth changing behaviour for everyone.

- Write it in memory, never in this file. This file holds what every task must do; memory holds what this run found out. A lesson appended here grows the always-loaded prompt and buries the rules it sits next to.
- Session detail (what happened, the command, the wrong result) goes in the day memory note. Only the conclusion that survives the day gets promoted to `MEMORY.md`, where it loads with the workspace.
- A lesson that has held across unrelated tasks, and that a senior engineer would otherwise get wrong, has become a rule: promote it to the owning `AGENTS.md` or skill, cite the motivating PR or issue, and drop the memory copy if memory still carries it.
- Keep the lesson short and cite what it came from, so the next reader can check it instead of trusting it.

## Pointers

A pointer is a line the agent always has in context that names material it does not: a skill's description, or an `AGENTS.md` line that links a guide. Its wording decides when the agent reads the material.

- Say what the material is, then list the cases that should send the agent to it.
- Put the triggering word first.
- Give each case one trigger. Two phrasings of one case are one case.
- Leave out what the target already says about itself.

## Structure

- Separate steps (what the agent does, in order) from reference (what it consults).
- Keep in the main file what every case needs. Move what only some cases need into a file behind a pointer.
- Keep a concept's definition, rules, and caveats under one heading.
- End every step with a completion criterion the agent can check, and make it demand the full job: “every changed string checked” asks for more work than “strings reviewed”.
- When a step gets rushed because later steps are in view, sharpen its criterion first.

## Words

- State the target behavior: “write one-line comments”. A prohibition names the unwanted behavior and brings it to mind, so keep one only as a hard guardrail and pair it with the behavior you want.
- Reuse one compact word for a recurring idea, and prefer a word the model already knows over a coined one.
- Follow the [sentence rules](sentences.md) for voice and concision.

## Pruning

- Keep each meaning in one place.
- Let the environment answer what it can: `package.json` scripts, config files, directory layout, `--help` output. Write down what a reader cannot find by looking: the convention, the reason, the trap.
- Delete a sentence the model would obey without being told.
- Delete a line that no longer bears on what the document does.

## Skills

- A skill is a folder under `.agents/skills/` with a `SKILL.md` whose front matter has `name` and `description`.
- The description is the skill's pointer and is always loaded. Write it for the model, with one trigger per case.
- Keep `SKILL.md` short. Reference material goes in sibling files that the main file points to.

## Checks

- Every path, command, and link in the file resolves.
- The root `AGENTS.md` is under 20,000 characters.
- A changed rule has no second copy in another layer.
