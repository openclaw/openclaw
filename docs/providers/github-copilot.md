---
summary: "Sign in to GitHub Copilot from OpenClaw using the device flow or non-interactive token import"
read_when:
  - You want to use GitHub Copilot as a model provider
  - You need the `openclaw models auth login-github-copilot` flow
  - You are choosing between the built-in Copilot provider, Copilot SDK harness, and Copilot Proxy
title: "GitHub Copilot"
---

OpenClaw can use GitHub Copilot as a model provider or agent runtime in three ways.

## Three ways to use Copilot in OpenClaw

<Tabs>
  <Tab title="Built-in provider (github-copilot)">
    The default and simplest path. It does not need VS Code.

    <Steps>
      <Step title="Run the login command">
        ```bash
        openclaw models auth login-github-copilot
        ```

        You will be prompted to visit a URL and enter a one-time code. Keep the
        terminal open until it completes.
      </Step>
      <Step title="Set a default model">
        ```bash
        openclaw models set github-copilot/claude-sonnet-5
        ```

        Or in config:

        ```json5
        {
          agents: {
            defaults: { model: { primary: "github-copilot/claude-sonnet-5" } },
          },
        }
        ```
      </Step>
    </Steps>

  </Tab>

  <Tab title="Copilot SDK harness plugin (copilot)">
    Install the external `@openclaw/copilot` plugin when you want GitHub's
    Copilot CLI and SDK to run agent turns for selected
    `github-copilot/*` models.

    ```bash
    openclaw plugins install @openclaw/copilot
    ```

    Then opt a model or provider into the runtime:

    ```json5
    {
      agents: {
        defaults: {
          model: "github-copilot/gpt-5.6-sol",
          models: {
            "github-copilot/gpt-5.6-sol": {
              agentRuntime: { id: "copilot" },
            },
          },
        },
      },
    }
    ```

    Without this `agentRuntime` setting, `github-copilot/*` models keep using the
    built-in provider. See [Copilot SDK harness](/plugins/copilot).

  </Tab>

  <Tab title="Copilot Proxy plugin (copilot-proxy)">
    Use the **Copilot Proxy** VS Code extension as a local bridge. OpenClaw talks to
    the proxy's `/v1` endpoint (default `http://localhost:3000/v1`) and uses the
    model list you configure.

    The `copilot-proxy` plugin ships with OpenClaw and is enabled by default.
    Configure the base URL and model ids with:

    ```bash
    openclaw models auth login --provider copilot-proxy --set-default
    ```

    <Note>
    Choose this when you already run Copilot Proxy in VS Code or need to route
    through it. The VS Code extension must stay running.
    </Note>

  </Tab>
</Tabs>

## GitHub Enterprise (data residency)

If your organization uses a data-residency tenant (a
`*.ghe.com` host such as `your-org.ghe.com`), sign in to that tenant:

```bash
openclaw models auth login --provider github-copilot --method device-enterprise
```

In onboarding, choose **GitHub Copilot (Enterprise / data residency)**. Enter
the tenant root only (`your-org.ghe.com`), not a service host such as
`api.your-org.ghe.com`. OpenClaw saves it to config:

```json5
{
  models: {
    providers: {
      "github-copilot": { params: { githubDomain: "your-org.ghe.com" } },
    },
  },
}
```

Sign-in and Copilot requests then stay on the tenant's endpoints.

- Switching to a different domain requires a new sign-in. Switching back to public `github.com` clears `githubDomain`.
- `COPILOT_GITHUB_DOMAIN` overrides the domain everywhere. Set it for headless or CI setups.

### Tenant request identity

OpenClaw identifies itself to Copilot as `copilot-developer-cli`. Confirm that your
enterprise permits Copilot CLI and the model you want. If your tenant administrator or
GitHub support requires a different identity, set this header:

```json5
{
  models: {
    providers: {
      "github-copilot": {
        params: { githubDomain: "your-org.ghe.com" },
        headers: { "Copilot-Integration-Id": "vscode-chat" },
      },
    },
  },
}
```

`request.headers` takes precedence over provider `headers`, and
`memory.search.remote.headers` takes precedence for embeddings. This header
does not grant access to models or clients that your organization has disabled.

## Optional flags

| Command                                                                | Flag            | Description                                          |
| ---------------------------------------------------------------------- | --------------- | ---------------------------------------------------- |
| `openclaw models auth login-github-copilot`                            | `--yes`         | Overwrite an existing auth profile without prompting |
| `openclaw models auth login --provider github-copilot --method device` | `--set-default` | Also apply the provider's recommended default model  |

```bash
# Skip the re-login confirmation
openclaw models auth login-github-copilot --yes

# Login and set the default model in one step
openclaw models auth login --provider github-copilot --method device --set-default
```

## Non-interactive onboarding

The device-login flow requires an interactive TTY. For headless setup, import
an existing GitHub OAuth access token with `openclaw onboard --non-interactive`:

```bash
openclaw onboard --non-interactive --accept-risk \
  --auth-choice github-copilot \
  --github-copilot-token "$COPILOT_GITHUB_TOKEN" \
  --skip-channels --skip-health
```

Without the flag, onboarding uses `COPILOT_GITHUB_TOKEN`. It ignores `GH_TOKEN` and
`GITHUB_TOKEN`. To store a reference to the environment variable instead of plaintext, add
`--secret-input-mode ref`.

If no default model is set, setup picks one that your account can use. It
fails if your account has no model that supports streaming and tool calls. It never
replaces a default model you configured.

<AccordionGroup>
  <Accordion title="Interactive TTY required">
    The device-login flow requires an interactive TTY. Run it directly in a
    terminal, not in a non-interactive script or CI pipeline.
  </Accordion>

  <Accordion title="Model availability depends on your plan">
    The list depends on your GitHub plan and organization policy. See
    GitHub's [supported models per Copilot plan](https://docs.github.com/en/copilot/reference/ai-models/supported-models#supported-ai-models-per-copilot-plan).
    OpenClaw gets the list and context windows from Copilot, so new models appear without
    an OpenClaw upgrade. If a refresh fails, it keeps the last list.
  </Accordion>

  <Accordion title="Thinking levels">
    Use `/think xhigh` or `/think max` when the selected model offers that
    level. Copilot decides the levels for your account. Gemini models do not offer `max`.
    See [Thinking levels](/tools/thinking) for session and per-message controls.
  </Accordion>

  <Accordion title="Environment credentials">
    `COPILOT_GITHUB_TOKEN` is the only environment variable that activates
    this provider. If you have only `GH_TOKEN` or `GITHUB_TOKEN`, sign in or set
    `COPILOT_GITHUB_TOKEN`. A profile you select explicitly stays selected; otherwise the
    variable can be used before saved profiles.
  </Accordion>

  <Accordion title="Token storage">
    Device login stores the token in OpenClaw's local secret store, and the
    auth profile (`github-copilot:github`) holds only a `tokenRef`. If login reports that it cannot write
    the store, repair the state-directory or database permissions.

    The store is not encrypted at rest; it relies on state-directory
    permissions. `--secret-input-mode plaintext` stores the token inline instead, and
    `openclaw secrets audit --check` reports it.

  </Accordion>
</AccordionGroup>

## Memory search embeddings

If you have logged in to Copilot, you can use it for
[memory search](/concepts/memory-search) embeddings without a separate API key:

```json5
{
  memory: {
    search: {
      provider: "github-copilot",
      // Optional: override the auto-discovered model
      model: "text-embedding-3-small",
    },
  },
}
```

<a id="config" />
<a id="how-it-works" />

Without `model`, OpenClaw picks the first available of `text-embedding-3-small`,
`text-embedding-3-large`, and `text-embedding-ada-002`. Availability depends on your GitHub plan.
If none is available, setup reports the error, unless you configured
`memory.search.fallback`.

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="OAuth and auth" href="/gateway/authentication" icon="key">
    Auth details and credential reuse rules.
  </Card>
</CardGroup>
