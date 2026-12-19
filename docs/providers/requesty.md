---
summary: "Use Requesty's unified OpenAI-compatible router to access hundreds of models in OpenClaw"
title: "Requesty"
read_when:
  - You want a single API key for many LLMs
  - You want to sign in to Requesty from OpenClaw instead of pasting an API key
  - You want to run models via Requesty in OpenClaw
---

[Requesty](https://requesty.ai) routes requests to hundreds of models behind a
single OpenAI-compatible endpoint and API key, with per-request pricing and
prompt caching. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for auth and
config; Requesty-specific values are below.

| Property        | Value                                                |
| --------------- | ---------------------------------------------------- |
| Provider id     | `requesty`                                           |
| Package         | Bundled with OpenClaw (no install step)              |
| Auth env var    | `REQUESTY_API_KEY`                                   |
| Onboarding flag | `--auth-choice requesty-oauth` or `requesty-api-key` |
| Direct CLI flag | `--requesty-api-key <key>`                           |
| API             | OpenAI-compatible (`openai-completions`)             |
| Base URL        | `https://router.requesty.ai/v1/`                     |
| Default model   | `requesty/requesty-free`                             |
| Model catalog   | Auto-discovered via `/v1/models/managed`             |

Browser sign-in and the `requesty/requesty-free` default first ship in OpenClaw
2026.12.18-beta.1. On 2026.12.15, use `--auth-choice requesty-api-key`. A new
setup writes `requesty/claude-sonnet-5-5`.

## Browser sign-in

```bash
openclaw onboard --auth-choice requesty-oauth
```

In the Control UI, open **Settings → Models → Connect** and choose
**Requesty OAuth** instead.

OpenClaw opens Requesty's sign-in page. After you approve access, it creates a
Requesty API key named `OpenClaw (<hostname>)` and stores it in an OpenClaw
auth profile. If you belong to more than one Requesty group, OpenClaw asks
which group owns the key.

Requesty returns the browser to `http://127.0.0.1:<port>/callback` on the
computer that runs the Gateway. When your browser runs on another computer,
that page fails to load: copy its address from the browser and paste it into
OpenClaw to finish.

To sign in on an existing install:

```bash
openclaw models auth login --provider requesty --method oauth
```

If you omit `--method`, the CLI asks you to choose a method when the Gateway is
running. Without a running Gateway, the CLI defaults to browser sign-in. To
supply an existing key instead, use `--method api-key`.

Each browser sign-in creates a new key. The login command above writes to
`requesty:default` and leaves the primary model unchanged. Onboarding can bind
the model to a different profile. Run `openclaw models status` and check the
profile after `@` in the model reference, such as `requesty:setup-<id>`. To
replace that profile's key:

```bash
openclaw models auth paste-api-key --provider requesty --profile-id "<profile-id>"
```

This works with a running Gateway. To use browser sign-in for a named profile,
stop the Gateway first and add `--profile-id "<profile-id>"` to the login
command. Gateway login does not accept `--profile-id`.

Verify the model replies with the new key before deleting an earlier key at
[app.requesty.ai/api-keys](https://app.requesty.ai/api-keys). For an API key
instead of sign-in, create one at [app.requesty.ai](https://app.requesty.ai)
and use `--auth-choice requesty-api-key`.

## Default model and catalog

The default model `requesty/requesty-free` is a free, text-only managed policy,
so a new account can send its first message before adding credit. Switch to a
paid model for image input or a stronger model:

```bash
openclaw models set requesty/claude-sonnet-5-5
```

Once a key is configured, OpenClaw queries
`GET https://router.requesty.ai/v1/models/managed` with that key and publishes
the managed policies your key can route to, with Requesty's live prices,
context window, output limit, vision, and reasoning flags. Managed policies are
addressed by bare name (`requesty-free`, `claude-sonnet-5-5`, `gpt-6-luna`,
`gemini-3.8-flash`), and Requesty picks the hosting provider under your
organization's routing and compliance settings. When discovery is unavailable,
the static catalog keeps those four defaults addressable. Run
`/models requesty` to see the list for your key.

Onboarding preserves your model entries and leaves generated catalog rows to
discovery. With `models.mode: "replace"`, it also writes the built-in catalog
because that mode skips discovery.

To pin a specific host (`vertex/claude-sonnet-4-6`,
`bedrock/claude-sonnet-4-6`), add that id under
`models.providers.requesty.models`; OpenClaw publishes authored rows alongside
the discovered policies.

## Behavior notes

- **Transport and reasoning:** requests use a Bearer token built from your API
  key. Streaming, tool calls, and vision input work for models whose catalog
  flags advertise them. `/think` levels are sent as `reasoning_effort` for
  models that report `supports_reasoning`.
- **Gemini routes:** Gemini-backed refs stay on the proxy-Gemini replay path.
  OpenClaw sanitizes Gemini thought signatures there but does not enable native
  Gemini replay validation.
- **Prompt caching:** OpenClaw does not send Anthropic `cache_control` markers
  or enable Requesty's `auto_cache`. Caching is controlled by Requesty and the
  upstream provider. Discovered cache read and write rates are for usage
  accounting only.
- **App attribution:** requests to `router.requesty.ai` carry
  `HTTP-Referer: https://openclaw.ai` and `X-Title: OpenClaw`. Custom headers
  you set elsewhere are preserved; these two are provider-owned.

## Troubleshooting

- Discovery runs only once a Requesty key is configured, by browser sign-in or
  `REQUESTY_API_KEY`; the list reflects what that key is approved to use.
- If browser sign-in reports that your account is not in a group yet, wait a
  moment and sign in again, or use an API key.
- If discovery fails, OpenClaw reports an unavailable catalog refresh and keeps
  the static rows; a rejected key is reported as an authentication failure
  rather than an empty catalog.
- If a policy you expect is missing, check the key's approved models and
  routing policies in the Requesty dashboard.
