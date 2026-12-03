import assert from "node:assert/strict";
import { test } from "node:test";
import { continueVerification, verificationRules } from "./handoff.mjs";
const ticket = "#43123/" + "a".repeat(48);
const extensionId = "p".repeat(32);
const dummy = "https://accounts.google.com/verify?state=synthetic-only";
function fixture(url = dummy) {
  const events = [];
  return {
    events,
    hash: ticket,
    extensionId,
    setRules: async (rules) => events.push(rules.addRules ? "install" : "retire"),
    receive: async (_endpoint, init) => {
      events.push("read");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      return { ok: true, json: async () => ({ url }) };
    },
    open: () => {
      events.push("navigate");
    },
  };
}
test("install, read, revoke, then navigate", async () => {
  const f = fixture();
  await continueVerification(f);
  assert.deepEqual(f.events, ["install", "read", "retire", "navigate"]);
});
test("reject foreign actions and retire the local grant", async () => {
  const f = fixture("https://ssl.gstatic.com/verify");
  await assert.rejects(continueVerification(f), /refused/);
  assert.deepEqual(f.events, ["install", "read", "retire"]);
});
test("rule and cleanup failure do not open a page", async () => {
  const f = fixture();
  await assert.rejects(
    continueVerification({
      ...f,
      setRules: async () => {
        throw new Error("rule denied");
      },
    }),
    /rule denied/,
  );
  assert.deepEqual(f.events, []);
  await assert.rejects(
    continueVerification({
      ...f,
      setRules: async (rules) => {
        if (!rules.addRules) {
          throw new Error("cannot retire");
        }
      },
    }),
    /cannot retire/,
  );
  assert.deepEqual(f.events, ["read"]);
});
test("static bytes cannot be a navigation or script destination", () => {
  const rules = verificationRules("http://127.0.0.1:43123/handoff/" + "b".repeat(48), extensionId);
  const assets = rules.find((x) => x.id === 102).condition;
  assert.deepEqual(assets.resourceTypes, ["image"]);
  assert.deepEqual(assets.requestMethods, ["get"]);
  assert.equal(
    new RegExp(assets.regexFilter).test(
      "https://ssl.gstatic.com/images/branding/googlelogo/2x/googlelogo_color_74x24dp.png",
    ),
    true,
  );
  assert.equal(
    new RegExp(assets.regexFilter).test(
      "https://ssl.gstatic.com/images/branding/googlelogo/2x/googlelogo_color_74x24dp.png?other=1",
    ),
    false,
  );
});
