---
name: agent-platform-api-survey
description: When surveying platforms for open APIs (trigger + readback), verify primary docs and repo status banners, label partial access honestly, report top/flops.
---

# Agent/platform open-API survey

Goal: a per-platform verdict table — Name | open API (ja/teilweise/nein) | what the API can do, especially trigger an agent AND read its result back (readback) | auth/cost keyword | official doc link | bridge-relevance for a Muse_Bridge/ClawMuse-style bridge-free integration (ja/nein + reason in a few words). Save the table as a workspace Markdown file when asked and report in the user's language with the requested top/flop lists. Success = every row backed by a primary source checked today, partial access labelled honestly, no invented capabilities.

## Verify against primary sources, not search snippets

- Prefer official docs and repo sources. Search snippets rank stale pages; a platform's current state often lives only in a repo README banner or a docs security/FAQ page.
- Read project status banners before verdicting: "archived" (e.g. Flowise) or "maintenance mode / self-host only, cloud discontinued" (e.g. Khoj) mean an API may exist but the project is stalled or narrowed — say so in the row instead of reporting a healthy open API.
- When web_search fails (provider_error) or returns nothing usable, do not guess doc URLs blindly (guessed paths 404 often). Fetch discovery surfaces instead: many doc sites expose `/llms.txt` (and `llms-full.txt`), `sitemap.xml`, or `.md`-suffixed page URLs; GitHub `raw.githubusercontent.com/<owner>/<repo>/<branch>/README.md` and `gh api repos/<owner>/<repo>/contents/<path>` work without search. Grep the fetched index/sitemap for the topic (e.g. `api`) to get canonical URLs, then fetch those.
- Distinguish transport from capability: a reachable docs host or a 200 on a raw asset proves nothing about the API surface; read the endpoint/reference page.

## Label trigger vs readback honestly

- "teilweise" when inbound exists but results cannot be read back: a webhook that answers 200 = accepted/started with no run id, result or callback (Grok Bot routine pattern), outbound-only MCP connectors, deep links that prefill but never send, share-sheet-only entry. Say which half is missing.
- "ja" with readback when a synchronous response returns the answer (chat/completions-style, prediction endpoints, Home Assistant `?return_response` / conversation process) or a pollable transcript/executions/runs endpoint exists (polling counts as readback; note it is async).
- Code-level frameworks (CrewAI, AutoGen/AG2, LangChain/LangGraph, LlamaIndex) are libraries, not hosted APIs: label them as code/self-host APIs and note any separate paid platform API (e.g. LangSmith Agent Server assistants/threads/runs) instead of implying a public SaaS endpoint.
- Model inference APIs (api.x.ai-style) are a different product from agent platforms; keep them separate in the verdict and in bridge-relevance reasoning.

## Method and scope

- For large scopes, split the platform list with a second agent when one is available, each researching independently; reconcile afterwards and spot-check the other's borderline (teilweise/nein) rows against primary sources. Mark facts vs Vermutung explicitly.
- Doc/repo analysis is sufficient; no account tests or live API calls against vendor accounts are needed. Keep writes limited to the requested report file unless the user authorizes more.
- Report disagreements between researchers as scope nuances or unverified claims, not as contradictions, unless a primary source actually conflicts.
