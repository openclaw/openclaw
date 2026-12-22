---
summary: "Use your omp pass (Stencil Cloud) with OpenClaw: setup, models, limits, and usage"
title: "omp pass"
read_when:
  - You have an omp pass and want to use it from OpenClaw
  - A Stencil model fails with "available through the omp CLI only"
---

The [omp pass](https://pass.omp.sh) is a Stencil Cloud subscription that serves
Claude, GPT, Gemini, DeepSeek, and Muse models under one key. The `stencil`
provider plugin connects OpenClaw to it with a browser sign-in or a personal API key.

| Property        | Value                                  |
| --------------- | -------------------------------------- |
| Provider id     | `stencil`                              |
| Package         | `@openclaw/stencil-provider`           |
| Auth env var    | `STENCIL_API_KEY` (`sk-omp-...`)       |
| Browser sign-in | `--auth-choice stencil`                |
| API key sign-in | `--auth-choice stencil-api-key`        |
| Direct CLI flag | `--stencil-api-key <key>`              |
| Base URL        | `https://cloud.stencil.so/v1`          |
| Default model   | `stencil/deepseek/deepseek-v4.1-flash` |

## Set up

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/stencil-provider
    ```
  </Step>
  <Step title="Connect your pass">
    In the Control UI, open **Settings > Model providers**, choose **omp pass**,
    and approve the one-time code in your browser. From a terminal:

    ```bash
    openclaw onboard --auth-choice stencil
    ```

    The code can be approved from any device, so this also works when OpenClaw
    runs on a remote machine. Tokens refresh automatically.

    To use an `sk-omp-...` key instead, choose the API key option or run
    `openclaw onboard --auth-choice stencil-api-key`.

  </Step>
  <Step title="Pick a model">
    ```bash
    openclaw models list --provider stencil
    openclaw models set stencil/deepseek/deepseek-v4.1-flash
    ```
  </Step>
</Steps>

## Models

OpenClaw lists the models your pass serves from `GET /v1/models` and hides rows
Stencil marks unavailable. Model refs keep Stencil's vendor prefix, for example
`stencil/anthropic/claude-opus-5-5`. Each vendor runs on its native API:

| Models          | API                                 |
| --------------- | ----------------------------------- |
| `anthropic/*`   | Anthropic Messages (`/v1/messages`) |
| `openai/*`      | OpenAI Responses (`/v1/responses`)  |
| Everything else | Chat Completions                    |

Token costs use Stencil's list prices, the same rates the pass draws its
included usage from. They are an estimate of pass usage, not a bill.

## Thinking levels

Claude and GPT models use the same levels as on Anthropic and OpenAI. Chat
Completions models send the level in `reasoning_effort`:

| Model               | Levels                                                    |
| ------------------- | --------------------------------------------------------- |
| DeepSeek V4.1 Flash | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| Muse Glimmer 1.5    | `off`, `low`, `medium`, `high`, `xhigh`                   |
| Gemini 4 models     | `off`, `low`, `medium`, `high`                            |

Muse Glimmer still reasons briefly at `off`. See [Thinking modes](/tools/thinking).

## Models limited to the omp CLI

Stencil can keep some models on a new pass to its own omp CLI for a period. A
request with an API key then fails with HTTP 403 `grant_client_restricted`
("available through the omp CLI only"). OpenClaw reports this as an unavailable
model and moves to your next fallback. It does not ask you to sign in again,
and your key keeps working for the other models. Use another listed model until
Stencil lifts the limit.

## Known issue: Gemini 4 Helium

OpenClaw currently rewrites `google/gemini-4-helium` to Google's newer
`google/gemini-helium` id for every provider, and Stencil serves only the
former, so `stencil/google/gemini-4-helium` returns "model not found". Use
another Gemini model on the pass until this is fixed.

## Usage

`openclaw status --usage` and the Control UI usage panel show the pass plan and
its 5-hour and weekly windows from `GET /v1/usage`.

## Related

- [Model providers](/concepts/model-providers)
- [Model failover](/concepts/model-failover)
- [Thinking modes](/tools/thinking)
