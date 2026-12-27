# Basic turns

## Sub-features

- `turn-dm` sends an isolated direct-message turn.
- `turn-group` sends a mention-targeted group turn.
- `turn-command` sends a native slash command targeted at the SUT bot.

## How to get to it (user POV)

- Open the bot's direct chat and send a normal message.
- Open the QA group, mention the bot, and send a normal message.
- Open the QA group and send `/status@<bot username>`.

## Driving it with the Telegram userbot runner

Follow [shared readiness and chat selection](../SKILL.md#3-check-readiness-and-run).

- **Drive a DM.** Run:

  ```bash
  mkdir -p "$TELEGRAM_E2E_PROOF_DIR/basic-turns"
  node "$TELEGRAM_E2E_SKILL_DIR/scripts/run-mock-sut-user-e2e.mjs" \
    --gateway-port "$TELEGRAM_GATEWAY_PORT" --mock-port "$TELEGRAM_MOCK_PORT" \
    --dm --timeout-ms 25000 \
    --text 'Please answer with OPENCLAW_E2E_BASIC only.' \
    --record "$TELEGRAM_E2E_PROOF_DIR/basic-turns/events.ndjson" \
    --output "$TELEGRAM_E2E_PROOF_DIR/basic-turns/summary.json"
  ```

  `summary.json` names the sent message, records at least one SUT message, and
  includes `OPENCLAW_E2E_BASIC` in `sutRevisionTexts`.

- **Confirm the boundary.** Require at least one `POST /v1/responses` row in
  `mock-openai-requests.ndjson`. The real Telegram event and provider request
  together prove the turn crossed both boundaries.

- **Drive a group turn.** Run:

  ```bash
  mkdir -p "$TELEGRAM_E2E_PROOF_DIR/basic-group"
  node "$TELEGRAM_E2E_SKILL_DIR/scripts/run-mock-sut-user-e2e.mjs" \
    --gateway-port "$TELEGRAM_GATEWAY_PORT" --mock-port "$TELEGRAM_MOCK_PORT" \
    --timeout-ms 25000 \
    --text '@{sut} Please answer with OPENCLAW_E2E_GROUP only.' \
    --record "$TELEGRAM_E2E_PROOF_DIR/basic-group/events.ndjson" \
    --output "$TELEGRAM_E2E_PROOF_DIR/basic-group/summary.json"
  ```

  Require the sent group message, a SUT reply containing
  `OPENCLAW_E2E_GROUP`, and one logged model request.

- **Drive a native command.** Run:

  ```bash
  mkdir -p "$TELEGRAM_E2E_PROOF_DIR/basic-command"
  node "$TELEGRAM_E2E_SKILL_DIR/scripts/run-mock-sut-user-e2e.mjs" \
    --gateway-port "$TELEGRAM_GATEWAY_PORT" --mock-port "$TELEGRAM_MOCK_PORT" \
    --timeout-ms 25000 --text '/status@{sut}' \
    --record "$TELEGRAM_E2E_PROOF_DIR/basic-command/events.ndjson" \
    --output "$TELEGRAM_E2E_PROOF_DIR/basic-command/summary.json"
  ```

  Require a SUT status reply and an empty `mock-openai-requests.ndjson`;
  `/status` answers before model execution.

## Gotchas

Shared groups contain unrelated traffic. Prefer `--dm` unless testing group behavior. Retain proof after runner scratch cleanup.
