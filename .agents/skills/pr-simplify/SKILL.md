---
name: pr-simplify
description: "Simplify your own change before opening a PR, pushing large repairs, or when asked to shrink a diff."
---

# Simplify the change

Read the complete diff against the target merge base, the request and existing proof. Apply [the repository guidance](../../../AGENTS.md) and affected directory guides. Review-only requests get findings. This pass neither replaces review nor grants publication authority.

**Try removing the biggest decision in the diff.** Which caller would get the wrong result? Check callers, history and supported upgrades before deciding. If nothing needs the new path, remove it. If the dependency is unclear, keep it and name the uncertainty. A change that already fits needs no rewrite.

- Look at the system left behind. Removing a wrapper but copying its policy into three callers makes the change worse. Keep distinct transport behavior and necessary migrations. Drop unrelated work without separating a shared change from its caller migration.
- Keep tests for distinct observable failures and independent contracts. Remove duplicate cases, mock echoes and scaffolding for obsolete behavior. Preserve real assertions, baselines and coverage. A failing check may expose a requirement the proposed deletion missed.
- Rerun the reproduction and affected checks after editing. Reuse evidence for unchanged inputs. Check that retired paths are unreachable and the surviving path still handles affected callers.

In the PR or existing task evidence, say what disappeared, what still works and why any new machinery is needed. Compare production and test changes against the merge base, not just an earlier draft.
