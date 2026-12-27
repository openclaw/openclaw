---
name: clawlink-account-billing
description: For ClawLink plan/billing questions (upgrade, downgrade, cancel, usage, data credit), use dashboard Billing and live docs, not the integration tool catalog.
---

# ClawLink account and billing

Use this when the user asks about their ClawLink subscription itself: changing plan (upgrade/downgrade), cancelling, invoices, tool-call usage/limits, or data credit. This is account management, not acting in a connected app; the clawlink-runtime integration workflow does not apply.

Intended result: the user gets the correct self-service path and current terms, and any plan change happens in their own browser session. Success is a verified dashboard/docs answer, not a tool-catalog workaround.

## Decision rules

- The live ClawLink tool catalog has no tools for ClawLink's own billing or plan management. Do not search it for these requests. Catalog hits like `github_billing_*` are GitHub organization budgets, not ClawLink billing — never substitute them.
- Plan management is user-facing in the browser: https://claw-link.dev/dashboard → Billing. It shows the current plan, tool-call usage (used / limit), data credit, renewal/cancellation date, plan cards with Polar checkout, and "Manage subscription" (Polar customer portal: payment method, invoices, cancel renewal). The agent cannot read or change this without the user's login; guide the user instead.
- Upgrades change the subscription in place (no double billing). For a downgrade, use the plan cards / Manage subscription; if no direct downgrade option is offered, cancel the higher plan's renewal and subscribe to the lower one. Without an active plan, connected apps are paused — flag this gap risk and prefer switching at the end of the paid period.
- Read current plans, prices, limits, and policies live from https://docs.claw-link.dev/billing (and the public-data page for credit math) instead of quoting remembered numbers; they change. Mid-term changes on yearly plans may be undocumented — point to ClawLink support (hello@claw-link.dev) when the docs do not cover the case.

## Boundaries

- Do not extract or reuse the plugin's stored ClawLink device credential to call account/billing endpoints, and do not attempt plan changes through integration tools.
- Reporting a genuine ClawLink fault follows the clawlink-runtime skill (CLAWLINK_REPORT_ISSUE); billing questions are not faults.
