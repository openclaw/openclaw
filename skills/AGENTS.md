# Bundled skills

Keep `skills/` for tasks people perform with an installed copy of OpenClaw.
Put plugin-specific instructions in the owning plugin. For contributor and
maintainer workflows, follow [skill ownership](../.agents/skills/AGENTS.md).

- For a new skill, explain what users gain by having it available before
  they install anything from ClawHub.
- Check examples from a workspace outside the repository. Quote helper paths
  under `{baseDir}` so they work when the installation path contains spaces.
- Treat `requires` as an eligibility filter. Before adding a requirement,
  check which working paths it would hide. Describe optional tools alongside
  the steps that use them. Keep alternatives usable independently.
- Follow the [source-comment rule](../AGENTS.md#design) in bundled skill helpers and tests.
