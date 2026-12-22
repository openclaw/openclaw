---
summary: "Use SubQ Snap for typed decisions, not chat completions"
title: "SubQ"
read_when:
  - Configuring SubQ Snap as a decision model
  - Using the SubQ Decisions API from OpenClaw
---

# SubQ

The `subq` plugin connects the optional [decision model role](/concepts/decision-models)
to the SubQ Decisions API, which hosts **SubQ Snap** models for Boolean judgments,
choices, and rubric scores. It does not provide chat, text generation, or agent
tool calling.

<Warning>
OpenClaw currently lists no SubQ Decision model. SubQ models will appear in the
**Decision** picker once the hosted model catalog publishes them. SubQ retired
`subq-snap-preview` on November 11, 2026
([SubQ Models page](https://docs.subq.ai/using-the-api/models/)). A saved
`subq/subq-snap-preview` selection shows as unavailable, and its evaluations return
`unsupported-input` without contacting SubQ. `openclaw doctor --fix` removes it.
</Warning>

## Install and configure

This external plugin is not published yet. Until it is, use a source checkout
containing `extensions/subq`, install its dependencies, and build OpenClaw. The
packaged plugin needs OpenClaw `2026.10.3` or newer.

After publication, install it with `openclaw plugins install @openclaw/subq`.
Create a SubQ API key at [console.subq.ai](https://console.subq.ai/) and store it
in **Settings → Secrets**. Merge this configuration with your existing settings;
preserve other entries in `plugins.allow`:

```json5
{
  plugins: {
    allow: ["subq"],
    entries: {
      subq: {
        enabled: true,
        config: {
          apiKey: { source: "store", provider: "default", id: "SUBQ_API_KEY" },
        },
      },
    },
  },
}
```

The plugin is disabled by default. Enabling it does not select a model or change
your primary model. Select a SubQ model in the Decision picker when the catalog
lists one. An individual agent can set its own `decisionModel`; an empty override
disables that role for the agent.

Credentials must be SecretRefs, not plaintext. Environment, file, and exec
SecretRefs are also supported; see [Secret management](/gateway/secrets). The
plugin does not read an ambient `SUBQ_API_KEY`. Do not paste API keys in chat.

## Use

With the plugin configured, `decision_evaluate` sends only the supplied state
and questions to SubQ. For example:

```json
{
  "state": { "ticket": "Checkout is unavailable for all customers." },
  "questions": {
    "escalate": {
      "type": "boolean",
      "instructions": "Does this require human incident response?",
      "criteria": {
        "true": "A widespread service outage",
        "false": "A routine support question"
      }
    }
  }
}
```

Boolean results return the probability of yes. Choice results return every
alternative's probability. Score results return fractional zero-based rubric
positions with their probabilities. Optional confidence is vendor-specific, not a
probability that the model is correct. Results never authorize external actions.
Automatic experimental consumers still require the separate
[Decision assistance opt-in](/concepts/experimental-features#decision-assistance).

## API and limits

The plugin calls `POST https://api.subq.ai/v1/systemone` with Bearer auth.

| Limit                 | Value                              |
| --------------------- | ---------------------------------- |
| Questions per request | 1–128                              |
| Question ID length    | 100 characters                     |
| Choice alternatives   | 2–255                              |
| Score levels          | 2–10                               |
| Input size            | 1 MiB, 20,000 JSON nodes, depth 32 |
| Request deadline      | At most 30 seconds                 |

Input is **text or JSON only**. The plugin does not send images or fetch URLs. Use
text, an object, or an array for state, not null. Oversized or unsupported requests
are rejected, not split or truncated. SubQ also enforces its own token limit. For
prices and context windows, see the
[Models page](https://docs.subq.ai/using-the-api/models/).

Evaluations send your input to SubQ and may incur charges. The plugin never
retries a paid call automatically.

| Error               | Cause                                                           |
| ------------------- | --------------------------------------------------------------- |
| `authentication`    | Invalid credentials or access                                   |
| `unsupported-input` | Input rejected                                                  |
| `rate-limited`      | Rate limit reached                                              |
| `transport`         | Insufficient credit (HTTP 402), or a service or network failure |

Check credits and model access in the console.

<a id="sources-and-verification" />

## Related

- [Decision models](/concepts/decision-models)
- [SubQ Decisions API](https://docs.subq.ai/endpoints/decisions-api/)
- [SubQ authentication](https://docs.subq.ai/using-the-api/authentication/)
- [SubQ data retention](https://docs.subq.ai/using-the-api/data-retention/)
