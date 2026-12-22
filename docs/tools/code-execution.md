---
summary: "code_execution: run sandboxed remote Python analysis with xAI"
read_when:
  - You want to enable or configure code_execution
  - You want remote analysis without local shell access
  - You want to combine x_search or web_search with remote Python analysis
title: "Code execution"
---

`code_execution` runs sandboxed Python analysis on xAI's servers. The bundled `xai` plugin
provides it.

<Warning>
  The data you analyze is sent to xAI. xAI bills $5 per 1,000 tool calls,
  plus the model's input and output tokens.
</Warning>

| Property           | Value                                                                             |
| ------------------ | --------------------------------------------------------------------------------- |
| Tool name          | `code_execution`                                                                  |
| Provider plugin    | `xai` (bundled, `enabledByDefault: true`)                                         |
| Auth               | xAI auth profile, `XAI_API_KEY`, or `plugins.entries.xai.config.webSearch.apiKey` |
| Default model      | `grok-4.7`                                                                        |
| Default timeout    | 60 seconds                                                                        |
| Default `maxTurns` | unset (xAI applies its own internal limit)                                        |

Use it for calculations, tables, statistics, and chart-style analysis, including data from
[`x_search`](/tools/web#x_search) or `web_search`. It cannot access your files, shell, repo,
or paired devices, and it keeps no state between calls. For local execution, use
[`exec`](/tools/exec).

## Setup

<Steps>
  <Step title="Provide xAI credentials">
    Sign in with an eligible SuperGrok or X Premium subscription. This also works
    from remote hosts:

    ```bash
    openclaw models auth login --provider xai --method oauth
    ```

    During a fresh install, the same choice is available in onboarding:

    ```bash
    openclaw onboard --install-daemon --auth-choice xai-oauth
    ```

    Or an API key:

    ```bash
    openclaw models auth login --provider xai --method api-key
    export XAI_API_KEY=xai-...
    ```

    Or via config:

    ```json5
    {
      plugins: {
        entries: {
          xai: {
            config: {
              webSearch: {
                apiKey: "xai-...",
              },
            },
          },
        },
      },
    }
    ```

    The same credentials also work for `x_search` and Grok `web_search`.

  </Step>

  <Step title="Enable and tune code_execution">
    By default, the tool is available only when the active model's provider is `xai`. Set
    `enabled: true` to use it with other providers, or `false` to turn it off. It stays
    hidden if the active model's provider is unknown.

    ```json5
    {
      plugins: {
        entries: {
          xai: {
            config: {
              codeExecution: {
                enabled: true, // required for a known non-xAI model provider
                model: "grok-4.3", // override the default xAI code-execution model
                maxTurns: 2,            // optional cap on internal tool turns
                timeoutSeconds: 60,     // request timeout (default: 60)
              },
            },
          },
        },
      },
    }
    ```

  </Step>

  <Step title="Verify tool availability">
    <a id="restart-the-gateway" />

    Send `/tools` in the conversation and check for `code_execution`. Config changes apply
    automatically with the default [hot reload](/gateway/configuration/hot-reload). Restart
    the Gateway service if you changed its environment.

  </Step>
</Steps>

## How to use it

Ask for the analysis explicitly, and include any data in the same prompt:

```text
Use code_execution to calculate the 7-day moving average for these numbers: ...
```

```text
Use x_search to find posts mentioning OpenClaw this week, then use code_execution to count them by day.
```

```text
Use web_search to gather the latest AI benchmark numbers, then use code_execution to compare percent changes.
```

## Errors

Without credentials, the tool returns this error:

```json
{
  "error": "missing_xai_api_key",
  "message": "code_execution needs xAI credentials. Run `openclaw onboard --auth-choice xai-oauth` to sign in with Grok, run `openclaw onboard --auth-choice xai-api-key`, set `XAI_API_KEY` in the Gateway environment, or configure `plugins.entries.xai.config.webSearch.apiKey`.",
  "docs": "https://docs.openclaw.ai/tools/code-execution"
}
```

## Related

<CardGroup cols={2}>
  <Card title="Exec tool" href="/tools/exec" icon="terminal">
    Local shell execution on your machine or paired node.
  </Card>
  <Card title="Exec approvals" href="/tools/exec-approvals" icon="shield">
    Allow/deny policy for shell execution.
  </Card>
  <Card title="Web tools" href="/tools/web" icon="globe">
    `web_search`, `x_search`, and `web_fetch`.
  </Card>
  <Card title="xAI provider" href="/providers/xai" icon="microchip">
    Grok models, web/x search, and code execution config.
  </Card>
  <Card title="Code Mode" href="/tools/code-mode" icon="code">
    A different feature: JavaScript programs that call OpenClaw tools.
  </Card>
</CardGroup>
