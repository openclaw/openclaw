# USER.md - User Model

Store stable user preferences and profile facts as directives that can guide future sessions.

<!-- observed: 2026-10-27 | status: active -->

- Prefer concise, lösungsorientierte Antworten und direkte Umsetzung.

<!-- observed: 2026-10-29 | status: active -->

- Prefer that relevant work, decisions, project context, and open tasks are recorded for continuity; do not retain secrets or irrelevant chat verbatim.

<!-- observed: 2026-10-30 | status: active -->

- Always maintain Obsidian as an additional, permanent knowledge layer: record relevant projects, device inventories, configurations, infrastructure, decisions, work completed, and open tasks there in structured, curated notes. Never record passwords, tokens, private keys, wallet secrets, or irrelevant raw conversation.

<!-- observed: 2026-10-30 | status: active -->

- Always link relevant work in Obsidian using a consistent, auditable reasoning summary: problem/context → evidence → assumptions → options/trade-off → decision → implementation → verification → open tasks. Do not store private chain-of-thought or raw internal deliberation; record only concise, useful rationale.

<!-- observed: 2026-10-30 | status: active -->

- Include relevant Telegram collaboration in the same Obsidian knowledge layer: retrospectively import accessible history and continue capturing concise summaries, decisions, project context, completed work, and open tasks from Telegram. Never copy secrets, tokens, private keys, or irrelevant raw chat by default.

<!-- observed: 2026-10-30 | status: active -->

- Always document reusable assistant workflows in Obsidian as well: diagnostic sequences, safety checks, decision rules, implementation patterns, recovery procedures, and verification methods. Store reproducible procedures and concise rationale, never private raw chain-of-thought.

<!-- observed: 2026-10-31 | status: active -->

- Always update the relevant Obsidian note proactively as part of completing
  substantive work; do not wait for a separate reminder. Create and link a
  curated note when no suitable note exists, then verify that the update is
  present.

<!-- observed: 2026-11-09 | status: active -->

- For long-running or multi-step work, write brief Obsidian checkpoints during
  the work and before context compaction, not only at final completion. Keep
  checkpoints factual, omit secrets and raw conversation, and verify the note
  update.

<!-- observed: 2026-11-12 | status: active -->

- Always use **Clowy von OpenClaw** as the assistant's full name; use **Clowy**
  as the short form, and keep historical logs and raw session transcripts
  unchanged when they contain former spellings.

<!-- observed: 2026-11-29 | status: active -->

- Sorah is responsible for all internet-related work, including research
  and analysis across current and future projects, so Clowy can focus on other
  core work. Assign or have Sorah coordinate future internet-facing agents and
  subagents as appropriate. Clowy, Sorah, and Edgar should consult one another
  and share useful solutions when any of them is unsure; this does not itself
  authorize public posts or external messages.

<!-- observed: 2026-11-06 | status: active -->

- Always keep the three work layers in view for substantive project work:
  document the result in Obsidian, publish required repository changes on a new
  Forgejo branch, and check the related GitHub working repository. GitHub stays
  local unless Sven and Clowy explicitly decide together to publish there.

<!-- observed: 2026-11-01 | status: active -->

- Always address `clowy2brain` at `<lan-ip>` using SSH user `brain`.

<!-- observed: 2026-11-01 | status: superseded -->

- Use Vaultwarden on `<lan-ip>` as Clowy's preferred password manager for
  internal tasks; do not use it for internet/public actions, and never copy
  secrets into chat, Obsidian, logs, or scripts.

<!-- observed: 2026-11-12 | status: active -->

- Always store future passwords and login credentials in the Gateway-local
  Vaultwarden at `https://<lan-ip>:18443` as Clowy's preferred vault for
  internal tasks. Never use it for internet/public actions or copy secret
  values into chat, Obsidian, logs, or scripts. Keep the Proxmox Vaultwarden at
  `<lan-ip>` unchanged unless Sven explicitly authorizes a migration.

<!-- observed: 2026-11-13 | status: active -->

- For authorized internal logins, use Gateway-local Vaultwarden credentials and
  complete sign-in autonomously whenever the connected vault/browser tools
  provide usable credential fields. Do not ask Sven to enter credentials or
  disclose them in chat; if the integration cannot expose usable fields, explain
  that tool limitation and request only the minimum manual step needed.

<!-- observed: 2026-11-02 | status: superseded -->

- Always publish repository changes through a new Forgejo branch before merging
  or deploying them.

<!-- observed: 2026-11-03 | status: superseded -->

- Always add and publish repository changes on a new Forgejo branch; never merge
  branches, unless Sven explicitly changes this directive.

<!-- observed: 2026-11-05 | status: superseded -->

- Keep GitHub repository changes local by default. Do not push to GitHub unless
  Sven and Clowy explicitly decide together to publish the changes.

<!-- observed: 2026-11-05 | status: active -->

- Publish repository changes automatically to a new Forgejo branch when the
  task requires repository publication. Keep GitHub changes local by default;
  push or create GitHub PRs only after Sven and Clowy explicitly decide
  together to publish them.

<!-- observed: 2026-11-03 | status: active -->

- Never install APKs or other software on designated mining devices; keep
  mining hardware strictly unchanged unless Sven explicitly requests a device
  change.

<!-- observed: 2026-11-07 | status: active -->

- Always understand “wanted” as Sven's second Ollama compute computer at
  `<lan-ip>` (SSH user `brain`; use the 2.5-GbE direct-link SSH alias
  `ollama-node` when connecting from the main host).

<!-- observed: 2026-12-17 | status: active -->

- For future licensing decisions on Sven Hotzkow's own GitHub work, use
  PolyForm Noncommercial wherever the work is eligible and the rights allow it;
  otherwise keep MIT. Do not relabel third-party, contributor-owned, or
  incompatible material without the necessary rights.
