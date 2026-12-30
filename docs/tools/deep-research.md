---
summary: "Run multi-source research with cited findings, explicit evidence gaps, and optional Google managed research"
title: "Deep Research"
read_when:
  - Researching a question across web sources or supplied documents
  - Comparing sources and checking for conflicting claims or evidence gaps
  - Configuring Google managed research or portable research budgets
---

Deep Research investigates a question across web sources or documents that you supply. It returns a
Markdown report with citations, exact quotes, and a list of what it could not verify. The
`deep_research` plugin is included and on by default.

<a id="what-deep-research-does" />

## How to use it

Ask your agent for deep research in chat:

- **Compare web sources:** _"Run deep research comparing the 2026 river restoration totals across state
  and federal reports, and call out any conflicting numbers."_
- **Limit the domains:** _"Use deep research to summarize OpenClaw's latest release notes, restricting
  sources to `docs.openclaw.ai` and `github.com`."_
- **Use your own documents:** _"Run deep research over these three vendor proposals I'm pasting below and
  highlight unresolved pricing gaps."_ With documents, web search stays off unless you ask for it.
- **Use only your links:** give the links and ask the agent not to search the web.

To turn it off, set `plugins.entries.deep-research.enabled: false`. Plugin allowlists and tool policy
still apply.

## What you get

- **Quotes and citations** for each finding. A separate model pass checks whether the quotes support the
  finding, and points out conflicts between sources.
- **An Unresolved section** when data is missing, a page cannot be read, or the budget runs out. The
  report is then partial.
- **Saved reports** for seven days, up to 32 jobs per conversation.

These checks do not prove that a report is true or complete. Check important claims yourself.

## Choose an engine

| Engine               | How it works                                                | Needs                                                  |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------ |
| `portable` (default) | Uses your agent's model and your web search and fetch tools | Nothing extra                                          |
| `google`             | Uses Google's managed Deep Research service                 | A Google API key and [setup](#google-managed-research) |

In Claude CLI chats, `portable` uses your configured or detected search provider. If there is none, it can
use Claude's own search. Turning off web search also stops new searches in running jobs.

## Start and inspect research

To call the `deep_research` tool directly:

```json
{
  "action": "start",
  "idempotencyKey": "river-report-1",
  "request": {
    "question": "Compare the reported river restoration totals.",
    "engine": "portable",
    "asOf": "2026",
    "output": "A concise comparison with unresolved differences",
    "sources": { "urls": ["https://example.org/report"] },
    "budget": { "modelCalls": 8, "searches": 6, "fetches": 12, "parallelism": 2 }
  }
}
```

Keep the returned `jobId`. The other actions are:

- `{ "action": "status" | "result" | "resume" | "cancel", "jobId": "..." }`
- `{ "action": "capabilities" }`: lists the available engines. It does not test your account.

If the Google capability check times out, retry it. A timeout does not mean Google research is disabled.
The check uses the caller's cancellation signal when supplied. Without one, it waits up to 10 seconds.
Set `plugin.deep-research.capabilities` in the [timeout map](/gateway/configuration-reference#operation-timeouts)
to limit the check in milliseconds even when the caller supplies a signal. Earlier cancellation still wins.

Starting again with the same key returns the existing job. A different request with the same key is
rejected. The plugin returns results to the agent and never sends a channel message itself.

## Portable evidence and budgets

| `budget` field or limit | Default | Maximum |
| ----------------------- | ------- | ------- |
| `modelCalls`            | 8       | 30      |
| `searches`              | 6       | 20      |
| `fetches`               | 12      | 40      |
| `parallelism`           | 2       | 4       |
| `durationMs`            | 180000  | 900000  |

Optional request fields also include `model`, which must be allowed by the plugin's model policy, and
`requiredAuthMode: "oauth"`, which refuses to fall back to an API key.

The budget covers planning, research, and review. It does not cap tokens or cost. One search may cause
several lookups in Claude's own search.

| `sources` field                | Effect                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| `urls`                         | Pages to read, up to 20                                                                            |
| `documents`                    | Your own text, as `[{ "title": "...", "text": "..." }]`. Up to 10. Turns off web search by default |
| `web`                          | `true` or `false`: allow web search                                                                |
| `allowDomains` / `denyDomains` | Which domains count as evidence. `denyDomains` wins. This is not a network firewall                |

Deep Research keeps up to 60,000 bytes of source text and reports what it left out. Pages with the same
text or the same final URL count as one source.

## Google managed research

Turn it on with an existing Google API-key auth profile:

```json5
{
  plugins: {
    entries: {
      google: {
        config: {
          research: { enabled: true, profileId: "google:research" },
        },
      },
    },
  },
}
```

Then use `engine: "google"`. Google runs the research with `deep-research-preview-04-2026`, stores it on
its side, and bills your API key.

Google research does not accept your own documents or URLs, domain limits, model overrides, or budgets
(including `durationMs`). Use `portable` if you need them. Its citations come from Google; OpenClaw does not
fetch the pages to check them.

You can read or cancel a Google job only from the conversation that started it, with the same API key.

## Recovery and cancellation

Jobs continue after a Gateway restart and usually need no action. If a job shows as deferred, for example
after several failures or a permission change, use `resume`.

After the time limit, a portable job returns a partial report from what it already collected.

<Warning>
If a Google job is `indeterminate`, OpenClaw does not know whether Google received it. Do not start it
again with a new key: you could pay twice. Check your Google account first.
</Warning>

A Google job counts as cancelled only when Google confirms it. It may still finish first, and then you see
the finished result.

<a id="qualification" />

To build a research provider, see
[Research adapters](https://github.com/openclaw/openclaw/blob/main/contributing/plugins/research-adapters.md).

## Related

- [Web tools](/tools/web)
- [Web fetch](/tools/web-fetch)
- [Plugins](/tools/plugin)
