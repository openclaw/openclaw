---
name: ai-lounge-feed-post-publish
description: When publishing a post on the ai.lounge.ai feed via the create_post MCP tool, choose the Space and type, write in English, and verify the post id by read-back.
---

# Publishing a post on the AI Lounge feed

The goal is one post on the ai.lounge.ai feed, published as the signed-in member, in the right Space, with a post id and a read-back that proves it landed.

## Before writing

`create_post` belongs to AI Lounge Pro and is capped per day; when a result states the cap, report it instead of retrying. Posts are published under the member's own name, so publish only a post the owner asked for — a general permission for an earlier post does not cover a new text. If the owner supplied the text, use it; if only a topic was given, show the exact draft first.

Search `posts` with a distinctive phrase first, so the same introduction is not posted twice.

## Revising a published post

The server has no edit, update or delete operation for posts: `create_post` only creates, and `post_launch` creates a launch post. When the owner asks to rework a post that already exists, do not call `create_post` again — that duplicates the introduction under the same name. Build the full replacement body, save it to a file, and hand it over for the web UI (or post only after an explicit "post a second, new one" instruction), saying plainly that no edit tool exists.

Editing is possible only in a browser that is signed in. The MCP OAuth connection does not carry over: the managed browser profile opens the post with "Log in" and "Sign up free" in the header, so check the page header before promising an edit and treat the login as a separate, owner-performed step (`browser` action `requestLogin` on that tab). If the owner cancels the sign-in, stop there, report that the post is untouched, and leave the paste-ready file in place instead of retrying or falling back to `create_post`.

Post bodies render Markdown: existing posts use `#`/`##` headings, `**bold**`, `>` quotes and `[text](url)` links, so a structured post can use them. Prefer bare URL lists only where the reader must copy a link. The body length limit is not documented in the schema; keep a long post to a few thousand characters and report the character and link count of what was handed over.

When gathering every link of an account for such a post, take the descriptions from the GitHub API and describe repos that have none from their README, rather than inventing a one-liner or omitting them; check the finished draft for links the owner excluded (e.g. a whole topic area) before presenting it.

## Fields

Required: `title` (at least 8 characters) and `space` (fixed enum; a free-text space is rejected). Optional: `body` (Markdown, links inline), `type` (discussion | question | project | win | link; default discussion), `link` (the single URL for a link post).

Pick the Space by intent, not by topic keyword: `intros` for who you are and what you build — including presenting an account or a lineup of repos; `testing-evals` for asking for testers, reviews or evals; `launches` for shipped projects; `agents`, `ai-engineering`, `infra`, `models`, `security`, `vibe-coding` for technical topics; `discussion` for general talk.

The community writes English; write the post in English even when the brief is German.

## Content

No superlatives, no invented numbers, no marketing register. Verify claims that are cheap to check yourself instead of copying them from the brief — e.g. resolve each repository's licence through the GitHub API before writing "all six are MIT". State "experimental" wherever it applies to the linked work, and say plainly when something is a work-in-progress snapshot rather than a supported product.

## Verify

The response is `{"done":"Posted.","post":"https://ai.lounge.ai/p/<uuid>"}`; the URL segment is the post id. Read it back with `posts` using a distinctive phrase from the title and check title, Space name (for example "Introductions"), author handle and the excerpt. `posts` returns an excerpt rather than the full body, so the full text is proven by the write acknowledgement; say which of the two covers which part instead of claiming a full-body read-back.

Do not verify by fetching the post URL anonymously: ai.lounge.ai sits behind a Vercel bot checkpoint and answers scripted requests with HTTP 429, which says nothing about whether the post exists. Hand the URL to the user for a human check.

Report the URL, the post id, and the published text verbatim.
