---
name: ai-lounge-member-product-publish
description: When adding or updating a member listing on ai.lounge.ai via the ai-lounge MCP, gather and verify the entry with the server's own limits and index lag.
---

# Publishing a Member Product on AI Lounge

The goal is one correct, non-duplicate listing on `ai.lounge.ai/member-products/<slug>`, verified through the MCP rather than a browser.

## Daily write quota

`add_my_product` allows 10 writes per member per day, and creation and update count against the same budget. The 11th call fails with `You've reached today's limit of 10 for "Add or update your product" from your AI tool. It resets at midnight UTC.` Reads (`member_products`, `member_profile`) are not affected, so verification still works after the cap.

Before a batch, add up the planned writes: one per new listing plus one per correction you expect. When the budget is short, bundle corrections into one call instead of fixing one field at a time, create the most important entries first, and report which entries were blocked and when they become possible instead of retrying — a retry does not reset the cap.

## Check before writing

Search `member_products` with the distinctive name tokens (`q` is a loose text search, so expect unrelated hits). Zero hits means "not there yet", not "search is broken". A listing created moments ago may not appear for roughly a minute — one immediate zero-hit re-check is not evidence that the write failed; re-query the same `q` after ~60 s before considering a retry, otherwise a duplicate listing is the likely outcome.

`add_my_product` with only `name` + `website` + `categories` and no `product` argument creates a new listing; passing `product` (slug or the site URL) updates the existing one. Use the update form for corrections — there is no delete.

## Field constraints

Required: `name`, `website`, and 1–3 category keys. Valid keys are a fixed list (ai-agents, sales, marketing, support, devtools, ai-infra, data, automation, productivity, content, voice, finance, hr, legal-security, health, education, commerce, real-estate, vertical, consumer); a free-text category is rejected. Optional: `tagline` (≤120 chars), `description` (≤800), `pricing_model` (free_trial | freemium | paid | contact), `price_from`, `pricing_page`, `is_ai` (default true).

Count `tagline` length before sending; the server states 120 characters, and a brief written by the user can easily exceed it. When trimming, keep the distinguishing claim (protocol, topology, "experimental") and drop the least load-bearing clause — put anything dropped back into the longer `description` so no user-supplied content is lost.

There is no tag/keyword field. State markers like "experimental" belong in the tagline or description text, and the visible categories come from the fixed keys.

## Choosing the categories

Keys map to fixed labels on the site: ai-agents → AI Agents & Assistants, devtools → Developer Tools & APIs, ai-infra → AI Infrastructure & Models, data → Data & Analytics, automation → Workflow Automation, productivity → Productivity & Collaboration, content → Content, Video & Design, voice → Voice & Communications, finance → Finance & Payments, sales → Sales & CRM, support → Customer Support, marketing → Marketing & SEO, legal-security → Legal, Security & Compliance, hr → HR & Recruiting, health → Healthcare, education → Education, commerce → Ecommerce & Retail, real-estate → Real Estate & Construction, vertical → Industry Software, consumer → Consumer Apps.

Pick by what the thing *is*, and check 3–4 comparable listings (`member_products` with `category=<key>`) before writing. Tools that connect, route or supervise agents — MCP servers, gateways, agent-to-agent bridges, messaging SDKs — are filed under `ai-agents` (+ `devtools`); model weights, adapters, inference and GPU/API infrastructure are filed under `ai-infra`. A weights artifact under `devtools` alone, or an agent bridge under `ai-infra`, misroutes discovery. A listing that is clearly miscategorised is corrected with the update form (`product=<slug>`), resending the unchanged tagline, description and pricing alongside the new categories, since omitted fields may be cleared.

`pricing_model` has no free/open-source value: `free_trial` implies a paid product with a trial and `freemium` a free tier with paid plans. For a free MIT project pick the closer of the two and say why instead of silently implying a price.

## What the MCP cannot do

The server exposes no pin, feature or ordering operation, and `update_my_profile` covers only headline, status line, about, role, company, website, city, hiring and open-to-work. Profile *projects* are a separate object type from Member Products and are not created or pinned through this server. When a request involves pinning or profile projects, say that no tool exists instead of hunting for a parameter or inventing an error message.

The tool description states a cap of 10 products per member; there is no tool that reports the current count, so derive it from `member_products` hits for the member's own product names.

## Verify

Query `member_products` with the longest distinctive phrase from the name — common words alone return zero even for a live listing ("One Million" missed, "OpenClaw One Million" found). Check name, both categories, pricing model, website and `built_by`. That read-back is the proof; the write response alone only echoes success plus the page URL (`Your product is listed on Member Products.`).

Index lag varies: zero hits at 60 s is not a failure. Allow a second wait of roughly 60–75 s and re-query the same phrase; only then treat the write as unconfirmed, and still do not re-create it. `member_products` returns the tagline as `what_it_does` but never the `description`, so a description change is provable only by the write acknowledgement — say so instead of claiming a read-back that covers it.

Do not verify by fetching the public page anonymously: ai.lounge.ai sits behind a Vercel bot checkpoint and answers scripted requests with HTTP 429, which says nothing about whether the listing exists. If a human-readable check is needed, hand the URL to the user.

Report before/after counts, the slug URL, the exact server response, and whether an existing listing would have been duplicated.
