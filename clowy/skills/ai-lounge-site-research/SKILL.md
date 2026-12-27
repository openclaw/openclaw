---
name: ai-lounge-site-research
description: When searching or reading ai.lounge.ai posts, members or pages, reach the site through the managed browser and use its on-site search; report coverage limits.
---

# AI Lounge site research

Goal: find whether AI Lounge (ai.lounge.ai) already has posts, members or pages about a topic, and report what was actually checked.

1. Do not treat a failed plain fetch as proof the site is down or content is absent. Direct `web_fetch`/`curl` requests to ai.lounge.ai are blocked by a "Vercel Security Checkpoint" (HTTP 429/403 JS challenge). Sandbox shell network access may also be unavailable; that is a route limitation, not a site fact.
2. Use the managed browser instead: open a labeled tab at `https://ai.lounge.ai/search?q=<terms>`. The Chromium engine passes the JS challenge without login. Read results with bounded `text` or `snapshot`; if the page is large, narrow by selector or query.
3. Results are grouped with per-category counts (Posts, Members, Pages, Newsletters, Member products, ...). Use the counts to judge relevance: broad terms like "github" mostly return newsletters and welcome posts. Refine the query (e.g. add the specific feature words) and check the Posts category before concluding a topic is uncovered.
4. Logged-out search covers public content only. State that member-only areas may not be covered; do not claim an exhaustive search of the whole community.
5. Stay read-only unless the user explicitly authorizes posting or logging in. Drafts for the user to post elsewhere are fine. Close the research tab when done.

6. To find AI Lounge's official social accounts (e.g. when asked for their Facebook/X/LinkedIn), open `https://ai.lounge.ai/about` in the managed browser and enumerate external links, e.g. evaluate `Array.from(document.querySelectorAll('a[href]')).map(a=>a.href).filter(h=>!h.includes('ai.lounge.ai'))` after scrolling to the footer. The homepage may show only a generic github.com link; the about/footer page carries the real channel list. Report only channels actually linked there; a guessed `facebook.com/<handle>` returning "content unavailable" supports absence but is not exhaustive proof. Treat handles as changeable facts, not permanent constants.
7. If `web_search` fails with a provider error, do not burn turns on browser-based search engines from this host: Google redirects to a /sorry CAPTCHA, DuckDuckGo HTML shows an anomaly challenge, and Bing may return generic results that ignore the query. Prefer the target site's own on-site search and navigation, and say which routes were actually checked.

Success: the search route actually reached the site, the relevant categories were inspected, and the answer distinguishes "no matching public post found" from "site unreachable".
