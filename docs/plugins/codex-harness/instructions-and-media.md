---
summary: "Codex side questions, instructions, context, media generation, and delivery"
read_when:
  - You need to know how instructions and context reach a Codex turn
  - You are debugging Codex media generation or delivery
title: "Codex instructions, context, and media"
sidebarTitle: "Instructions and media"
---

How instructions, context, and media reach a Codex turn. Part of the [Codex harness](/plugins/codex-harness) guide.

## Instructions and context

Codex turns get OpenClaw's instructions as Codex developer instructions. Codex's built-in personality is off, so your workspace persona files apply. For each file, see [Workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files).

- **Reply mode:** delivery rules arrive before each message, so you can switch modes in one conversation. On a message-tool-only turn without the message tool, the final text stays private.
- **Plugin context:** `before_prompt_build` context is added for each turn. A `systemPrompt` replacement applies to the thread; see [Changing the system prompt](/plugins/codex-harness/hooks#changing-the-system-prompt).
- **Connected apps:** a missing or disabled app produces one warning and doesn't stop the turn. A workspace plugin you disabled stays off, even with account-wide app access.
- **Context counts:** `/context`, `llm_input`, and context-engine budgets count OpenClaw's instructions, but not Codex's own additions such as `model_instructions_file`.

### Side questions

`/btw` runs in a temporary copy of the thread, so the main session's usage and context don't change. It keeps the thread's native tools and has a ten-minute limit. OpenClaw applies the parent's and current settings to hosted-app access and native-plugin approvals. Native MCP calls that Codex runs without requesting approval follow Codex's plugin settings. Newly enabled hosted apps require a normal turn before a side question can use them. Its token use appears in reply usage hooks and, with diagnostics, in `model.usage` events. See [BTW side questions](/tools/btw).

### GitHub credentials

With a [managed GitHub identity](/gateway/config-tools#tools.github), use `gateway_exec` for commands that need its credentials. Codex's native shell gets only the non-secret `GH_CONFIG_DIR`, and with a missing or tokenless profile, `gh` can fall back to the OS keyring.

## Media and delivery

OpenClaw chooses the provider for image, video, music, PDF, TTS, and media understanding from settings such as `agents.defaults.mediaModels.image`, `agents.defaults.mediaModels.video`, `pdfModel`, and `tts`. It delivers text, media, and approvals the usual way.

An image that Codex generates and saves is sent with the reply, even without text. If the agent already sent it to the same place, OpenClaw doesn't send it again. See [Images](/plugins/codex-harness/runtime-behavior#image-loader-ownership) to share an image that Codex only opened.
