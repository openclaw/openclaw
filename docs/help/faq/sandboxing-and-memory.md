---
summary: "Sandbox modes, host folder binds, and how agent memory persists"
title: "Sandboxing and memory"
read_when:
  - You are enabling or loosening the sandbox
  - Memory is not persisting the way you expect
---

## Sandboxing and memory

<AccordionGroup>
  <Accordion title="Is there a dedicated sandboxing doc?">
    Yes: [Sandboxing](/gateway/sandboxing). To run the whole Gateway in Docker, see [Docker](/install/docker).
  </Accordion>

  <Accordion title="Docker feels limited - how do I enable full features?">
    The default image is small and runs as the `node` user. It has no extra system packages, Homebrew, or browser. To add them:

    - `OPENCLAW_HOME_VOLUME` keeps `/home/node`, including caches.
    - `OPENCLAW_IMAGE_APT_PACKAGES` adds system packages to the image.
    - `OPENCLAW_INSTALL_BROWSER=1` adds Chromium.

    See [Docker](/install/docker).

  </Accordion>

  <Accordion title="Can I keep DMs personal but make groups public/sandboxed with one agent?">
    Yes. Set `agents.defaults.sandbox.mode: "non-main"`. Groups, channels, and DMs from other people then run in a sandbox, while your main session runs on the host. Limit the tools in sandboxed sessions with `tools.sandbox.tools`.

    See [Personal DMs and public groups](/channels/groups#pattern-personal-dms-public-groups-single-agent).

  </Accordion>

  <Accordion title="How do I bind a host folder into the sandbox?">
    Add it to `agents.defaults.sandbox.docker.binds` as `host:container:mode`, for example `["/home/user/src:/src:ro"]`. Use `:ro` for anything sensitive, because the sandbox does not protect these folders. Per-agent binds are added to the global ones, but are ignored with `scope: "shared"`.

    See [Sandboxing](/gateway/sandboxing#multiple-folders-for-one-agent).

  </Accordion>

  <Accordion title="How does memory work?">
    Memory is Markdown files in the agent workspace: daily notes in `memory/YYYY-MM-DD.md` and long-term notes in `MEMORY.md`. `MEMORY.md` is used only in private sessions.

    Before a long conversation is compacted, the agent is reminded to save important notes. Turn this off with `agents.defaults.compaction.memoryFlush.enabled: false`. See [Memory](/concepts/memory).

  </Accordion>

  <Accordion title="Memory keeps forgetting things. How do I make it stick?">
    Ask the bot to **write it to memory**. If it still forgets, check that the Gateway always uses the same [workspace](/concepts/agent-workspace).

  </Accordion>

  <Accordion title="Does memory persist forever? What are the limits?">
    Memory files stay until you delete them. A **conversation** is different: it is limited by the model's context window, so older parts get summarized. Memory search brings back what is relevant. See [Context](/concepts/context).

  </Accordion>

  <Accordion title="Does semantic memory search require an OpenAI API key?">
    No. The default is **OpenAI embeddings**, with an API key or, on some accounts, a Codex login. `openclaw memory status --deep` checks the embedding provider, but it is offline-only: stop the Gateway through its service owner, wait for it to release state ownership, then run the command.

    With the provider unset, set to `"auto"`, or set to `"local"`, memory search can return keyword results when no embedding provider is available. A configured `memory.search.fallback` may preserve semantic search after a primary-provider failure when OpenClaw can resolve and start the fallback and the existing index is compatible with it. An unresolved primary adapter can fail before fallback activation. If the fallback cannot read the index, OpenClaw keeps trying the primary and resumes semantic search only when the primary can use the existing index. See [provider-specific failure behavior](/concepts/memory-search#when-the-provider-is-missing-or-fails) and [provider selection and index recovery](/reference/memory-config#provider-selection).

    On a fresh setup with `memory.search.provider: "local"` and no working fallback configured, search remains keyword-only until the managed embedding server is set up. For local semantic search, follow [Set up only local embeddings](/plugins/llama-cpp#set-up-only-local-embeddings), which configures the local provider before setting up the managed server and embedding model. See [Memory search](/concepts/memory-search) for other providers.

  </Accordion>
</AccordionGroup>
