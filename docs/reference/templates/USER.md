---
summary: "Durable user preference and profile directives"
title: "USER template"
read_when:
  - Bootstrapping a workspace manually
---

# USER.md - User Model

Stable preferences and profile facts, one directive per line, each starting with `Always`, `Never`, or `Prefer`. Keep only current directives: replace a changed one in place<!-- workspace-file-memory -->, and keep history in `memory/`<!-- /workspace-file-memory -->. This file loads every session with a 4,000-character budget.

## Directives
