---
name: web-setup-form-diagnostics
description: When a web setup form appears inert, isolate browser validation, event handling, network submission, and backend GraphQL errors with safe test inputs.
---

# Web setup form diagnostics

1. Open the exact setup URL in a fresh browser context and capture the accessibility tree, current URL, and visible validation text before interacting, because stale element references and prior state can mimic a broken form.
2. Fill every field using the browser tool native field-fill action and then re-observe the fields, because controlled inputs must receive the framework normal input events.
3. Use syntactically valid non-production test values, never a real password, and do not submit an account-creating request unless the user explicitly authorizes it, because setup mutations are state-changing.
4. Click the submit button through the browser tool and immediately inspect the URL, visible text, and captured requests, because a successful submission should produce either navigation, a visible error, or a network request.
5. If the browser sends a request through a reverse proxy, record the exact browser Origin and inspect the backend's CSRF/Origin allowlist before changing client code, because the proxy origin can differ from the service's loopback origin. Permit only the exact trusted origin, keep the backend loopback-bound behind the authenticated proxy, and never use a wildcard origin.
6. Verify the origin fix with a syntactically shaped but deliberately invalid, non-production payload; require the request to reach ordinary input validation (for example HTTP 400) rather than proxy/CSRF rejection, and confirm no action started or data changed.
7. If the browser shows no request, inspect the form element, input validity, submit-button type, and client-side validation messages without changing application code, because native validation or an event-handler branch can stop submission before the network layer.
6. If the console reports `crypto.subtle` or `digest` as unavailable on an HTTP origin, classify it as a secure-context frontend failure and prefer HTTPS; if the user explicitly authorizes the operation, invoke the documented GraphQL mutation from the same browser context while keeping the password in the password field and verify the response and resulting navigation, because this preserves the secret and proves whether the backend resolver works.
7. Test the backend independently with a read-only-safe invalid payload against the documented endpoint, using a command such as:

curl -sS -H 'content-type: application/json' --data-raw '{"query":"mutation CreateInitialUser($email: String!, $password: String!) { public { create_initial_user(email: $email, password: $password) { id email role } } }","variables":{"email":"invalid","password":"not-a-real-password"}}' http://HOST:PORT/graphql

Require a structured validation error, because that proves routing and resolver reachability without creating an account.
7. Separate frontend and backend findings in the report: browser-side validation/event path, request/response evidence, and backend resolver evidence; do not attribute an inert form to unrelated service state without evidence.
8. After any browser instrumentation, reload the page before the user real attempt, because monkey-patching fetch or changing DOM values can invalidate framework state.

## Result format

Report the smallest verified finding, the next safe user action, and any remaining blocker. Never include passwords, tokens, cookies, or full sensitive request bodies.