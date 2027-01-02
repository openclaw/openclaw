---
summary: "CLI reference for `openclaw promos` (list and claim promotional model offers)"
read_when:
  - You want to try a free promotional model offer from ClawHub
  - You are configuring a provider through a promotion instead of onboarding
title: "Promos"
---

# `openclaw promos`

Find and claim promotional model offers from ClawHub. Claiming an offer sets up the provider and adds its
models. Your default model changes only if you agree.

```bash
openclaw promos list
openclaw promos claim <slug>
openclaw promos claim <slug> --api-key <key> --set-default
openclaw promos claim <slug> --api-key <key> --set-default --json
```

## `openclaw promos list`

Shows current offers with their models, time remaining, and claim command. `--json` prints the raw data.

<a id="passive-discovery-in-models-list" />

`openclaw models list` does not show offers.

## `openclaw promos claim <slug>`

The command checks that the offer is still live and works with your OpenClaw version. It uses your existing
provider credentials, or signs you in and shows where to get a free key. Existing model aliases are kept.

| Flag              | Effect                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--api-key <key>` | Provide the key without a prompt (key-based offers only). To keep it out of your shell history, set the provider's variable, such as `OPENROUTER_API_KEY`.            |
| `--set-default`   | Make the offer's suggested model your default without asking.                                                                                                         |
| `--json`          | Print the claim result as one JSON object. Without saved credentials, add `--api-key` for key-based offers, or sign in once without `--json` for sign-in-only offers. |

When the offer ends, the provider stops serving the free models. Your settings and credentials stay. Switch
models with `openclaw models set <model>`.

## Related

- [CLI reference](/cli)
- [`openclaw models`](/cli/models) — the models these promotions apply to
