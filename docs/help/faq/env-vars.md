---
summary: "How OpenClaw loads environment variables and why service starts lose them"
title: "Env vars and .env loading"
read_when:
  - You are setting API keys through env or .env
  - Your env vars disappeared after starting the Gateway as a service
---

## Env vars and .env loading

<AccordionGroup>
  <Accordion title="How does OpenClaw load environment variables?">
    It reads the environment of its own process, then `.env` in the current directory, then `~/.openclaw/.env`. A value that is already set is normally not replaced.

    Put provider keys in `~/.openclaw/.env`. OpenClaw ignores provider keys and endpoint settings in a workspace `.env`.

    You can also set variables in config. They apply only when not already set:

    ```json5
    {
      env: {
        vars: {
          OPENROUTER_API_KEY: "sk-or-...",
          GROQ_API_KEY: "gsk-...",
        },
      },
    }
    ```

    See [Environment variables](/help/environment) for the full order.

  </Accordion>

  <Accordion title="I started the Gateway via the service and my env vars disappeared. What now?">
    A service does not get the variables from your shell. Two fixes:

    1. Put the keys in `~/.openclaw/.env` (recommended).
    2. Let OpenClaw read missing keys from your login shell:
       ```json5
       {
         env: {
           shellEnv: {
             enabled: true,
             timeoutMs: 15000,
           },
         },
       }
       ```
       You can also set `OPENCLAW_LOAD_SHELL_ENV=1`.

  </Accordion>

  <Accordion title='I set COPILOT_GITHUB_TOKEN, but models status shows "Shell env: off." Why?'>
    "Shell env: off" only means that OpenClaw does not read your login shell. It does **not** mean that your variables are missing.

    If the Gateway runs as a service, put the token in `~/.openclaw/.env`, restart the Gateway, and check again:

    ```bash
    openclaw models status
    ```

    `GH_TOKEN` and `GITHUB_TOKEN` do not enable Copilot. You can also sign in with `openclaw models auth login --provider github-copilot`.

  </Accordion>
</AccordionGroup>
