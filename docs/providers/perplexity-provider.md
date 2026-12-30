---
summary: "Set up Perplexity for web search and Decision models"
title: "Perplexity"
read_when:
  - You want to configure Perplexity as a web search provider
  - You need the Perplexity API key or OpenRouter proxy setup
---

The Perplexity plugin adds a `web_search` provider and a Decision model. Web search uses
the Perplexity Search API (results with filters) or Sonar (written answers with
citations), directly or through OpenRouter.

<Note>
For how the agent uses the search tool, see [Perplexity search](/tools/perplexity-search).
</Note>

| Property    | Value                                                                  |
| ----------- | ---------------------------------------------------------------------- |
| Type        | Web search and Decision provider                                       |
| Auth        | `PERPLEXITY_API_KEY` (native) or `OPENROUTER_API_KEY` (via OpenRouter) |
| Config path | `plugins.entries.perplexity.config.webSearch.apiKey`                   |
| Overrides   | `plugins.entries.perplexity.config.webSearch.baseUrl` / `.model`       |
| Get a key   | [perplexity.ai/settings/api](https://www.perplexity.ai/settings/api)   |

## Install plugin

```bash
openclaw plugins install @openclaw/perplexity-plugin
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Getting started

<Steps>
  <Step title="Set the API key">
    ```bash
    openclaw configure --section web
    ```

    Or set the key directly:

    ```bash
    openclaw config set plugins.entries.perplexity.config.webSearch.apiKey "pplx-xxxxxxxxxxxx"
    ```

    A key exported as `PERPLEXITY_API_KEY` or `OPENROUTER_API_KEY` in the Gateway
    environment also works.

  </Step>
  <Step title="Start searching">
    OpenClaw selects Perplexity when its key is the available search credential. To
    always use it:

    ```bash
    openclaw config set tools.web.search.provider perplexity
    ```

  </Step>
</Steps>

## Search modes

If you set `webSearch.baseUrl` or `webSearch.model`, searches always use Sonar,
whatever key you have. Otherwise the key decides. A key in the config wins over environment variables.

| Key prefix | Transport                                                  | Features                                         |
| ---------- | ---------------------------------------------------------- | ------------------------------------------------ |
| `pplx-`    | Native Perplexity Search API (`https://api.perplexity.ai`) | Structured results, domain/language/date filters |
| `sk-or-`   | OpenRouter (`https://openrouter.ai/api/v1`), Sonar model   | AI-synthesized answers with citations            |

A configured key with any other prefix uses the Search API. Sonar uses
`perplexity/sonar-pro` by default; change it with
`plugins.entries.perplexity.config.webSearch.model`.

## Native API filtering

| Filter                               | Description                                                            | Transport   |
| ------------------------------------ | ---------------------------------------------------------------------- | ----------- |
| `count`                              | Results per search, 1-10 (default 5); ignored by Sonar                 | Both        |
| `freshness`                          | Recency window: `day`, `week`, `month`, `year`                         | Both        |
| `country`                            | 2-letter country code (`us`, `de`, `jp`)                               | Native only |
| `language`                           | ISO 639-1 language code (`en`, `fr`, `zh`)                             | Native only |
| `date_after` / `date_before`         | Published-date range in `YYYY-MM-DD`                                   | Native only |
| `domain_filter`                      | Max 20 domains; allowlist or `-`-prefixed denylist, never mixed        | Native only |
| `max_tokens` / `max_tokens_per_page` | Content budget across all results / per page; `max_tokens` max 1000000 | Native only |

Native-only filters return an error with Sonar.
`freshness` cannot be combined with `date_after`/`date_before`.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Environment variable for daemon processes">
    <Warning>
    A Gateway running under launchd or systemd does not see a key you exported in a
    shell. Set the key in `~/.openclaw/.env` or through `env.shellEnv`. See
    [Environment variables](/help/environment).
    </Warning>
  </Accordion>

  <Accordion title="OpenRouter proxy setup">
    To search through OpenRouter, set `OPENROUTER_API_KEY` (prefix `sk-or-`) instead of
    a Perplexity key. OpenClaw then uses Sonar.
  </Accordion>
</AccordionGroup>

## Decision models

The plugin also supports Perplexity's
[Decisions API](https://docs.perplexity.ai/docs/decisions/quickstart) as a
[Decision model](/concepts/decision-models). Connect it with an API key, or set
`PERPLEXITY_API_KEY` for the Gateway:

```bash
openclaw models auth login --provider perplexity-decisions --method api-key
```

Decisions do not use the web-search key in the plugin config or `OPENROUTER_API_KEY`.

Then select `perplexity-decisions/pplx-decider-v1.2` in the Decision picker, or set
`agents.defaults.decisionModel` to it. Connecting the key does not select the model.

| Limit        | Value                                  |
| ------------ | -------------------------------------- |
| Evidence     | Text and JSON; no images               |
| Questions    | Up to 128 per request                  |
| Choice       | 2–255 options                          |
| Score        | 2–10 levels                            |
| Request size | 256K tokens for evidence and questions |

Confidence is not the probability of the chosen option, and it does not guarantee a
correct answer. See
[API prices](https://docs.perplexity.ai/docs/decisions/quickstart#pricing).

## Related

<CardGroup cols={2}>
  <Card title="Perplexity search tool" href="/tools/perplexity-search" icon="magnifying-glass">
    How the agent invokes Perplexity searches and interprets results.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="gear">
    Full configuration reference including plugin entries.
  </Card>
</CardGroup>
