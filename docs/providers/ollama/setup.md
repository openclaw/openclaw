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
    Loopback, private-network, `.local`, and bare-hostname Ollama URLs do not need a real key. Use the placeholder `ollama-local`.
  </Accordion>
  <Accordion title="Remote and Ollama Cloud hosts">
    Public remote hosts and `https://ollama.com` require a real credential: `OLLAMA_API_KEY`, an auth profile, or the provider's `apiKey`. For direct hosted use, prefer the `ollama-cloud` provider.
  </Accordion>
  <Accordion title="Custom provider ids">
    A custom provider with `api: "ollama"` follows the same rules. For example, an `ollama-remote` provider on your LAN can use `apiKey: "ollama-local"`. `memory.search.provider` can also name a custom provider id.
  </Accordion>
  <Accordion title="Auth profiles">
    Auth profiles hold only the credential. Put `baseUrl`, `api`, models, headers, and timeouts in `models.providers.<id>`. If you have an older `auth-profiles.json` file, run `openclaw doctor --fix` to import its keys, then move any `baseUrl` in it to the provider config.
  </Accordion>
  <Accordion title="Memory embedding scope">
    OpenClaw sends an embedding key only to the host it was set for:

    - A provider key goes only to that provider's host.
    - `memory.search.remote.apiKey` and per-agent overrides go only to their remote embedding host.
    - `OLLAMA_API_KEY` from the environment is treated as an Ollama Cloud key. By default, it is not sent to self-hosted servers.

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

        Setup first looks for a model already loaded in memory that supports tools
        and has at least 16K of context. It tests the model with a real reply before
        saving.

        In the desktop app, you can use an installed model that is not loaded.
        Choose **Choose connection** on the Ollama card, then **Local only**.
      </Step>
      <Step title="Select a model">
        Enter an Ollama address such as `localhost:11434`, or an HTTPS URL. If Ollama cannot be reached, correct the address or cancel. If no installed model qualifies, setup asks before it downloads a recommended one.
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

    `--custom-base-url` and `--custom-model-id` are optional. The defaults are the
    local host and an installed model with tool support and at least 16K of context.

    - Without `--custom-model-id`, ordinary setup downloads `gemma4` only when
      no installed model qualifies and the host does not already list it. If
      the download fails, setup falls back to an installed chat model. It stops
      when no chat model can be selected, such as on a signed-out host with
      only cloud models. Pull a chat model or sign in, then retry.
    - With `--reset`, setup validates the model choice first; failed validation
      stops before resetting or downloading. Automatic selection needs a
      non-empty installed inventory, and a model whose chat capability is still
      unknown at that point can be accepted, so chat capability may only be
      confirmed after the reset. A named local model must already be installed
      and able to chat; pulling a different model does not help. A named Cloud
      model can pass with an empty inventory once sign-in and model inspection
      confirm it can chat. Ordinary setup runs after the reset and can still
      download a model.
    - If the local model you name is missing, ordinary setup attempts to
      download it.
    - If a download fails without `--reset`, setup prefers installed fallback models meeting
      the 4,000-token chat minimum. Unknown context windows use the usual default. If none
      qualify, setup keeps the first chat model and warns you to pull a larger one before
      chatting. Reset keeps its existing download and fallback behavior.
    - If Ollama cannot be reached, setup stops without saving.
    - Cloud tags such as `gemma4:cloud` need `ollama signin` on the Ollama host.
    - Embedding-only models cannot be the chat default.

    Running Ollama onboarding again replaces the model list in
    `models.providers.ollama`. Save any custom model entries first.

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

`Cloud + Local` serves local and `:cloud` models through one Ollama host. Run
`ollama signin` on that host first. Setup then suggests hosted models such as
`minimax-m3:cloud`, `kimi-k3:cloud`, and `glm-5.2:cloud`.

If the host is signed out, setup skips cloud models. Sign in and run setup again to
include them.

For cloud models without a local server, see [Ollama Cloud](/providers/ollama-cloud).
