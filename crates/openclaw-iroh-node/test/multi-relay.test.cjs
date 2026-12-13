"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const binding = require("../index.js");
const { relayBin, startRelay } = require("./support/procs.cjs");
const { ALPN } = require("./support/proto.cjs");

test(
  "reports a replacement home after its selected relay stops",
  {
    skip: relayBin() ? false : "iroh-relay not found",
    timeout: 90000,
  },
  async (t) => {
    const first = await startRelay();
    t.after(() => first.stop());
    const second = await startRelay();
    t.after(() => second.stop());
    const endpoint = await binding.bind({
      secretKey: crypto.randomBytes(32),
      relayUrls: [first.url, second.url],
      alpns: [ALPN],
    });
    t.after(() => endpoint.close());
    t.signal.addEventListener("abort", () => void endpoint.close(), { once: true });
    const watcher = await endpoint.watchHomeRelay();
    let home;
    for (let list = await watcher.next(); list; list = await watcher.next()) {
      home = list.find((status) => status.connected)?.url;
      if (home) {
        break;
      }
    }
    assert.ok(home === first.url || home === second.url);
    const stopped = home === first.url ? first : second;
    const surviving = home === first.url ? second : first;
    await stopped.stop();
    let replacement;
    for (let list = await watcher.next(); list; list = await watcher.next()) {
      replacement = list.find((status) => status.connected)?.url;
      if (replacement === surviving.url) {
        break;
      }
    }
    assert.equal(replacement, surviving.url);
    assert.deepEqual(
      endpoint.homeRelayStatus().map((status) => status.url),
      [surviving.url],
    );
    const client = await binding.bind({
      secretKey: crypto.randomBytes(32),
      relayUrl: surviving.url,
      ipTransports: false,
    });
    t.after(() => client.close());
    const accepted = endpoint.accept();
    const connection = await client.connect(endpoint.id(), ALPN, { relayUrl: replacement });
    assert.equal((await accepted).remoteId(), client.id());
    assert.equal(connection.pathKind(), "relay");
  },
);
