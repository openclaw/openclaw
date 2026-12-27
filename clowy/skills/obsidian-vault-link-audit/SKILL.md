---
name: obsidian-vault-link-audit
description: When auditing Obsidian vault links or navigation, find the active vault, check wikilinks and index reachability, make only evidence-based link fixes, and verify.
---

# Obsidian vault link audit

1. Find the active vault from the user's Obsidian operating note or explicit configuration; do not assume the workspace itself is the vault.
2. Inventory Markdown notes and parse Obsidian wikilinks, excluding external URLs and heading/alias suffixes; resolve targets by note path or unique basename, and treat paths outside the vault (such as media outputs or repository docs) as ordinary external path references rather than broken note links. When a wikilink's target note does not exist but the surrounding text points to a real workspace artifact or file, verify that file exists and replace the wikilink with the plain path reference; do not create a stub note to satisfy the link.
3. Check navigation from the main index: verify every substantive note is reachable directly or through a curated project index, and inspect isolated notes before deciding whether they are genuinely orphaned.
4. Read the index and candidate notes before editing; add links only where their subject is supported, preserve existing organization, and avoid creating backlinks solely to inflate graph connectivity.
5. Re-run the link and reachability checks after edits; report counts only from the completed check, and inspect its output before recording results. Append the audit entry to the vault's operating note only after reading its current contents; then reopen it and confirm the new entry is present before claiming it was recorded.
6. Prefer concise, curated thematic links and retain the vault's existing privacy and documentation conventions.