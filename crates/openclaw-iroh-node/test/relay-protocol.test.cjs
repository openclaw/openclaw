"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const binding = require("../index.js");
const { relayBin, startRelay } = require("./support/procs.cjs");

test(
  "refuses relays that cannot bind authentication to their URL",
  {
    skip: relayBin() ? false : "iroh-relay not found",
    timeout: 15000,
  },
  async (t) => {
    // A 1.7 relay without public URLs can offer only the legacy protocols.
    const relay = await startRelay({ urlBound: false });
    t.after(() => relay.stop());
    const endpoint = await binding.bind({
      secretKey: crypto.randomBytes(32),
      relayUrl: relay.url,
      ipTransports: false,
    });
    t.after(() => endpoint.close());
    t.signal.addEventListener("abort", () => void endpoint.close(), { once: true });
    const watcher = await endpoint.watchHomeRelay();
    for (let list = await watcher.next(); list; list = await watcher.next()) {
      assert.ok(
        list.every((status) => !status.connected),
        "legacy relay was admitted",
      );
      const error = list.find((status) => status.lastError)?.lastError;
      if (error) {
        assert.match(error, /supports none of the offered protocol versions: iroh-relay-v3/);
        assert.ok(list.some((status) => status.protocolIncompatible));
        return;
      }
    }
    assert.fail("endpoint closed without a protocol rejection");
  },
);
