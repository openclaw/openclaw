---
name: facebook-profile-page-visibility
description: Diagnose Facebook profile-vs-Page visibility and logged-out login walls; separate ClawLink/Graph Page actions from owner-only UI/2FA clicks.
---

Use when asked to make a Facebook profile/Page visible to logged-out visitors, to diagnose why a Facebook URL shows a login wall, or to prepare Facebook publishing. Goal: correctly classify the account, state what is automatable vs owner-only, and prove public reach from outside — without ever handling the owner's password or 2FA.

## Classify the account first (profile vs Page)

A `facebook.com/<numeric-id>` URL is not necessarily a Page. IDs in the `615…` range are typically a personal profile (often in professional mode), which Facebook gates behind login for logged-out visitors. Confirm, do not assume:

- `facebook_list_managed_pages` (ClawLink) lists only Pages the connected account manages. If the URL's ID is absent from that list, it is not a managed Page — usually a personal profile. `facebook_get_page_details` on it errors with "not found in your managed pages".
- Professional mode already exposes a PUBLIC Page delegate with its own numeric ID and a canonical `/people/<Name>/<id>/` URL, distinct from the login-gated profile URL. That delegate is the public presence to use/share; the profile URL itself stays login-gated.

## Prove reach from outside (logged-out)

Fetch the URL with no session (if the host proxy returns `CONNECT 403` for facebook.com, retry with `--noproxy '*'` / direct egress, or from an open-egress host). Read the served HTML:

- Public Page: `og:title` is the account name and real content is served (large body, posts/followers).
- Login wall / restricted: generic `<title>Facebook</title>`, no `og:title`, and "Dieser Inhalt ist momentan nicht verfügbar" / "Anmelden" / login markers. A managed browser with no Facebook session shows this same wall — it is not proof of a broken page.

## What can and cannot be automated

- The Page **username** (which sets `facebook.com/<username>` and replaces the canonical `/people/<Name>/<id>/` URL) exists only in the desktop web Page admin. Neither the mobile app nor its settings has a username field: "Seite bearbeiten" and the full "Seiteneinstellungen" list contain none, even after scrolling to the contact-info block. Do not spend a device run hunting for it, and do not report a username as set until the canonical URL actually changed. On Android the web admin is normally not a workaround; settle this in ONE pass with three checks, then report and stop: (a) device Chrome on `https://www.facebook.com/` — expect the cookie dialog, then a `m.facebook.com` login form (no session; the app's login does not carry over to Chrome); (b) `https://business.facebook.com/settings/pages/<id>` — expect the marketing landing page with an "Anmelden" button; (c) the app's in-app browser (`com.facebook.browser.lite.BrowserLiteInMainProcessBottomSheetActivity`) is not exported, so `am start` with the admin URL fails with SecurityException — the logged-in app session cannot be borrowed that way. The Meta Business Suite app is usually not installed (`pm list packages | grep -i facebook`); installing it is an owner decision, not a fix. With (a)-(c) dead, route the username to the owner's desktop, using the fallback names in the order the owner gave, and name the screenshot that proves the blocker.
- While auditing a Page as admin, read the "Kontaktinformationen" block: a public Page can expose the owner's e-mail and phone number worldwide. Report it as a finding and let the owner decide; removing it is a settings change, not a post.
- A phone number can appear TWICE there: as the "Telefonnummer" field and again as the linked WhatsApp primary account (`+49 …`, "Primäres Konto"). Clearing only the phone field leaves the number public. Before reporting success, dump the edit screen (`uiautomator dump`, match `text`/`content-desc` with `bounds`) and list every contact row — one per field plus one per linked messaging account.
- Removing the phone field: open the row, tap "Entfernen", confirm in the "Telefonnummer entfernen?" dialog. The app returns to "Seite bearbeiten" with the row greyed out and empty — there is no save button to press. Clearing the text or tapping the row's inline X is not the removal path, and a dialog opened on a neighbouring row (e-mail) must be closed with its X, never saved.
- To keep the WhatsApp integration but drop the number from the Page, switch off "WhatsApp-Konto auf Seite anzeigen" instead of deleting the linked account; that hides it from the info block while the button and link stay functional. Confirm afterwards anonymously (`curl --noproxy '*'` on `mbasic.facebook.com/<page-id>`, grep for the digits and for `+49` → 0 hits, e-mail unchanged).
- ClawLink/Graph `facebook_*` tools manage Pages only. There is NO profile→Page conversion API (Meta does not expose it); do not search for one or promise an automated conversion. `facebook_update_page_settings` exposes only about/description/general_info/phone/emails/website — NOT `is_published` or age/country restrictions. Personal-profile visibility/privacy is not reachable by any app.
- In the app/UI a professional-mode profile likewise has no "convert profile to Page" flow: the profile ⋯ settings menu only offers "deactivate professional mode" (which removes the public Page delegate), and the Creator Dashboard is content/insights/tools only — do not hunt for a convert button. The owner's real choices are to keep professional mode and use the existing public Page delegate, or create a new standalone Page (a separate create flow). A new Page does not automatically inherit the profile's followers/friends; say so when the owner wants to "bring the followers over".
- Publishing/visibility changes that need the logged-in UI (conversion, publish state, restrictions, profile audience) are owner clicks. Give a short plain-language click path (German if the owner writes German), not jargon.
- A newly created classic Page gets a NEW numeric ID; the profile's number cannot be kept as the Page ID (the display name can stay). Say so when the owner asks to "keep the number".

## Safety boundary (hard)

Never ask for, accept, or guess the owner's password or 2FA. Use only an already-present, valid logged-in browser session (check `browser` action=profiles/status; an isolated managed profile is not logged in, and an extension/existing-session profile that is `running:false` is not connected). If a login or 2FA screen appears, stop, screenshot it, report to the owner, and let them click that one step; continue only if a valid session stands afterward. Prefer reversible actions; do not delete or unpublish an existing Page without explicit owner approval. Document each step with a screenshot and record the outcome.
