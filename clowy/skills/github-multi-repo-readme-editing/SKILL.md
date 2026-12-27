---
name: github-multi-repo-readme-editing
description: When making the same narrowly scoped README edit across multiple GitHub repositories, enumerate targets, preserve each file, apply concurrency-safe changes, and verify results.
---

# Multi-repository GitHub README edits

1. Resolve the exact repository set from the authenticated account and fully exhaust pagination. Apply explicit exclusions before any file reads; do not infer that a display-name or similarly named repository is an exclusion.
2. Discover the live schemas for README read and file-update actions before calling them. Fetch each target repository's current default-branch README and its blob SHA; decode content according to the returned encoding. Never reconstruct a README from memory, truncated output, or a stale local copy.
3. Search the complete README for the exact requested text and prepare a minimal replacement that changes only those occurrences. Skip files with no exact match; report ambiguous or variant spellings rather than broadening the replacement silently.
4. Update each README using its current blob SHA as a concurrency guard. If the file changed or the SHA is rejected, refetch and reassess that file before retrying. Do not retry a write with stale content.
5. Verify each successful update by fetching the new default-branch README and checking the requested replacement, the old exact phrase's absence where applicable, and preservation of surrounding content. Report per-repository changed, unchanged, failed, and unverified outcomes; never claim all repositories were processed unless the full target list was exhausted.
