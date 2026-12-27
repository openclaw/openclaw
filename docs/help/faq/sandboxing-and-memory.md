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
    No. The default provider is **OpenAI embeddings**, with an API key or, on some accounts, a Codex login. Embeddings add search by meaning. With the default or `local` provider, search falls back to keywords when embeddings aren't available. A provider you name yourself, such as `openai`, reports search as unavailable instead. See [When the provider is missing or fails](/concepts/memory-search#when-the-provider-is-missing-or-fails).

    To test yours, open **Memory → Overview** in the Control UI and read the **Embeddings** row, or click **Test** if it shows **No recent check**. From a terminal, `openclaw memory status --deep` tests it too, but only while the Gateway is stopped.

    For local search without a key, set up the managed llama.cpp server first: follow [Set up only local embeddings](/plugins/llama-cpp#set-up-only-local-embeddings). Setting `memory.search.provider: "local"` on its own leaves search keyword-only. See [Memory search](/concepts/memory-search) for all providers.

  </Accordion>
</AccordionGroup>
