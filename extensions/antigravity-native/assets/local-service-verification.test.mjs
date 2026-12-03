import assert from "node:assert/strict";
import { test } from "node:test";
import { openBrowserGuardChannel, verificationAction } from "./local-service-verification.mjs";

const id = "a".repeat(32);
const action = "https://accounts.google.com/verify?state=synthetic-private-value";

test("a stock verification action can enter only exact HTTPS Google Accounts", () => {
  assert.equal(verificationAction([null, action, action]), action);
  for (const value of [
    "https://accounts.google.com.example.invalid/verify",
    "https://accounts.google.com@elsewhere.invalid/verify",
    "https://a@accounts.google.com/verify",
    "https://accounts.google.com:444/verify",
    "http://accounts.google.com/verify",
    action + "#fragment",
    action + " https://accounts.google.com/another",
  ]) {
    assert.equal(verificationAction([value]), undefined);
  }
});

test("the private starter and action are single-use; the starter never contains the action", async (t) => {
  const stop = new AbortController();
  const browser = await openBrowserGuardChannel({ id, signal: stop.signal });
  t.after(browser.dispose);
  const handoff = browser.handoff(action, stop.signal);
  assert.throws(() => browser.handoff(action, stop.signal), /busy/);
  const first = await fetch(handoff.entry);
  assert.equal(first.status, 200);
  const html = await first.text();
  assert.equal(html.includes(action), false);
  const [, port, token] = /bridge\.html#([1-9][0-9]+)\/([a-f0-9]{48})/u.exec(html);
  const grant = "http://127.0.0.1:" + port + "/handoff/" + token;
  assert.equal((await fetch(handoff.entry)).status, 404);
  assert.equal((await fetch(grant, { method: "POST" })).status, 404);
  const reply = await fetch(grant);
  assert.equal(reply.headers.get("cache-control"), "no-store");
  assert.deepEqual(await reply.json(), { url: action });
  assert.equal(await handoff.received, true);
  assert.equal((await fetch(grant)).status, 404);
  handoff.dispose();
  const retry = browser.handoff(action, stop.signal);
  assert.equal(new URL(retry.entry).origin, new URL(handoff.entry).origin);
  assert.notEqual(retry.entry, handoff.entry);
  assert.equal((await fetch(handoff.entry)).status, 404);
  retry.dispose();
});

test("phase cancellation retires an unclaimed grant without closing the browser channel", async (t) => {
  const lifetime = new AbortController();
  const phase = new AbortController();
  const browser = await openBrowserGuardChannel({ id, signal: lifetime.signal });
  t.after(browser.dispose);
  const handoff = browser.handoff(undefined, phase.signal);
  phase.abort();
  assert.equal(await handoff.received, false);
  assert.equal((await fetch(handoff.entry)).status, 404);
  const next = browser.handoff(action, lifetime.signal);
  assert.equal((await fetch(next.entry)).status, 200);
});
