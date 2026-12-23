---
summary: "Connect OpenClaw to Ollama: auth rules, onboarding, and cloud models through a local host"
read_when:
  - You are connecting OpenClaw to Ollama for the first time
  - You need the auth rules for local, LAN, remote, or cloud hosts
  - You want cloud and local models served through one Ollama host
title: "Ollama setup"
sidebarTitle: "Setup"
---

## Auth rules

<AccordionGroup>
  <Accordion title="Local and LAN hosts">
    Loopback, private-network, `.local`, and bare-hostname Ollama URLs do not need a real bearer token. OpenClaw uses the `ollama-local` marker for these.
  </Accordion>
  <Accordion title="Remote and Ollama Cloud hosts">
    Public remote hosts and `https://ollama.com` require a real credential: `OLLAMA_API_KEY`, an auth profile, or the provider's `apiKey`. For direct hosted use, prefer the `ollama-cloud` provider.
  </Accordion>
  <Accordion title="Custom provider ids">
    A custom provider with `api: "ollama"` follows the same rules. For example, an `ollama-remote` provider pointed at a private LAN host can use `apiKey: "ollama-local"`; sub-agents resolve that marker through the Ollama provider hook instead of treating it as a missing credential. `memory.search.provider` can also point at a custom provider id so embeddings use that Ollama endpoint.
  </Accordion>
  <Accordion title="Auth profiles">
    SQLite auth stores hold the credential for a provider id; put endpoint settings (`baseUrl`, `api`, models, headers, timeouts) in `models.providers.<id>`. Older flat `auth-profiles.json` files such as `{ "ollama-windows": { "apiKey": "ollama-local" } }` are not a runtime format; `openclaw doctor --fix` imports them into SQLite as an `ollama-windows:default` API-key profile with a backup. A `baseUrl` value in that legacy file is noise and should move to provider config.
  </Accordion>
  <Accordion title="Memory embedding scope">
    Bearer auth for Ollama memory embeddings is scoped to the host it was declared for:

    - A provider-level key is sent only to that provider's host.
    - `memory.search.remote.apiKey` and per-agent overrides are sent only to their remote embedding host.
    - A pure `OLLAMA_API_KEY` env value is treated as the Ollama Cloud convention and is not sent to local/self-hosted hosts by default.

  </Accordion>
</AccordionGroup>

## Getting started

<Tabs>
  <Tab title="Onboarding (recommended)">
    <Steps>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard
        ```

        Select **Ollama**, then pick a mode: **Cloud + Local** or **Local only**. For hosted models without a local Ollama host, choose **Ollama Cloud** instead.

        On a fresh guided setup, OpenClaw first checks the default or configured
        Ollama host. Automatic discovery considers only models already loaded in
        memory, as reported by `/api/ps`, with tool support and at least 16K of
        context confirmed by `/api/show`. An eligible model installed on disk but
        not loaded is not an automatic candidate. The selected route still needs
        a real completion before OpenClaw saves it; discovery never pulls or
        loads an idle model.

        To use an installed but idle model in desktop Models, choose
        **Choose connection** on the Ollama card, then **Local only**. This
        explicit setup path can prepare an eligible installed model for the live
        check without requiring it to be loaded already.
      </Step>
      <Step title="Select a model">
        Both modes accept Ollama addresses like `localhost:11434` (HTTP) or explicit HTTPS, including with `--custom-base-url`. Use **Ollama Cloud** for `ollama.com`. If `/api/tags` fails, retry the address or cancel without saving. After a successful listing, setup shows `gemma4:latest` once and asks before pulling a recommended tool-capable model if none qualifies. `Cloud + Local` also checks the host’s cloud sign-in.

        If the picker downloads a suggested model, setup saves image support when the Ollama host reports vision for that download.
      </Step>
      <Step title="Verify">
        ```bash
        openclaw models list --provider ollama
        ```
      </Step>
    </Steps>

    Non-interactive:

    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --auth-choice ollama \
      --custom-base-url "http://ollama-host:11434" \
      --custom-model-id "qwen3.5:27b"
    ```

    If Ollama cannot list installed models at `/api/tags`, unattended setup stops
    without requesting a download or saving the configuration. Check the Ollama
    address and retry. If the list succeeds but the requested local model is
    missing, setup can download it.

    `--custom-base-url` and `--custom-model-id` are optional. Omitting the base URL
    uses the local default host. Without a model ID, setup prefers an installed
    model with tool support and at least 16K of context, favoring non-reasoning
    models and then smaller models. If none qualifies, it tries the `gemma4`
    suggested model. When the daemon confirms it is signed out, automatic selection
    skips Cloud tags and aliases hosted on Ollama Cloud. If the listing omits
    capabilities, setup inspects the remaining models. If none can chat, both
    normal setup and reset stop before downloading a suggested model or changing
    the config. Sign in or pull a local chat model, then retry.

    You can select a Cloud tag such as `gemma4:cloud` even when the daemon doesn't
    list it. If the daemon reports that it is signed out, setup fails without saving
    the requested Cloud model or choosing a substitute. Run `ollama signin` on the
    configured host and retry. Otherwise, setup asks the daemon for the selected
    model's capabilities without pulling it. If the daemon doesn't report capabilities,
    OpenClaw uses its bundled Cloud catalog for image support. Unrecognized tags
    then default to text only. An installed alias pointing to a self-hosted Ollama
    server does not require an Ollama Cloud sign-in.

    A local model advertised as embedding-only cannot be selected as the chat
    default. Setup reports an error and leaves the existing configuration intact;
    reset preflight also rejects an explicitly selected embedding-only model or
    an inventory advertised as entirely embedding-only. Models that support both
    completion and embeddings remain eligible.

    Existing configured embedding rows are not deleted. Remove them from
    `models.providers.ollama.models`, or rerun Ollama onboarding to rebuild the
    list. Re-onboarding replaces that provider's model catalog, so preserve any
    custom model entries you want to keep before running it.

  </Tab>

  <Tab title="Manual setup">
    <Steps>
      <Step title="Install and start Ollama">
        Get it from [ollama.com/download](https://ollama.com/download), then pull a model:

        ```bash
        ollama pull gemma4
        ```

        For hybrid cloud access, run `ollama signin` on the same host.
      </Step>
      <Step title="Set a credential">
        For a local or LAN host, any value works:

        ```bash
        export OLLAMA_API_KEY="ollama-local"
        ```

        Or in config, for a server on this machine that needs no key: `openclaw config set models.providers.ollama.apiKey "ollama-local"`.

        For `https://ollama.com`, use the real key instead:

        ```bash
        export OLLAMA_API_KEY="your-real-key"
        ```

        In config, the `apiKey` value `OLLAMA_API_KEY` means "read this environment variable", so the variable must be set.
      </Step>
      <Step title="Select the model">
        ```bash
        openclaw models list
        openclaw models set ollama/gemma4
        ```

        Or in config:

        ```json5
        {
          agents: {
            defaults: {
              model: { primary: "ollama/gemma4" },
            },
          },
        }
        ```
      </Step>
    </Steps>

  </Tab>
</Tabs>

## Cloud models through a local host

`Cloud + Local` routes both local and `:cloud` models through one reachable
Ollama host — this is Ollama's hybrid flow and the mode to pick during setup
when you want both.

OpenClaw prompts for the base URL, discovers local models, and checks
`ollama signin` status. When signed in, it suggests hosted defaults
(`minimax-m3:cloud`, `kimi-k3:cloud`, `glm-5.2:cloud`).
If the host is signed out, setup skips cloud models even if `ollama list`
still shows them. They are not saved or selected as the default. To include them,
run `ollama signin` on the host and repeat setup. If account verification is
temporarily unavailable, `Cloud + Local` keeps the models listed by the host
but does not suggest additional cloud models.

For cloud-only access without a local daemon, use `openclaw onboard --auth-choice ollama-cloud` and see [Ollama Cloud](/providers/ollama-cloud) — that path does not need `ollama signin` or a running server:

```bash
openclaw onboard --auth-choice ollama-cloud
openclaw models set ollama-cloud/minimax-m3
```

The Ollama Cloud model list comes from live `https://ollama.com/api/tags`
discovery with your key, so the picker reflects the current hosted catalog.
Without a usable key, OpenClaw shows its bundled Ollama Cloud catalog.
