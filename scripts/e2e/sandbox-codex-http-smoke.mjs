import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { responseRecords } = await import(
  pathToFileURL(resolve(process.argv[2], "response.mjs")).href
);
assert.equal(
  execFileSync(process.execPath, [resolve(process.argv[2], "http.mjs"), "--protocol"], {
    encoding: "utf8",
  }),
  "openclaw-codex-http-v1\n",
);
// Compare the packaged data with the reference on this guest. Python is used only by this check.
const data = JSON.parse(readFileSync(resolve(process.argv[2], "address-policy.json"), "utf8"));
const referenceScript = `
import ipaddress, json
def rules(version, constants):
    special = [constants._multicast_network, constants._linklocal_network]
    if version == 4:
        special += [constants._reserved_network, constants._loopback_network,
                    ipaddress.IPv4Network(constants._unspecified_address)]
    else:
        special += [*constants._reserved_networks, ipaddress.IPv6Network("::/128"),
                    ipaddress.IPv6Network("::1/128")]
    return dict(special=list(map(str, special)), private=list(map(str, constants._private_networks)),
                privateExceptions=list(map(str, constants._private_networks_exceptions)))
print(json.dumps([rules(4, ipaddress.IPv4Address._constants), rules(6, ipaddress.IPv6Address._constants)]))
`;
const reference = JSON.parse(
  execFileSync("python3", ["-I", "-B", "-c", referenceScript], { encoding: "utf8" }),
);
assert.deepEqual([data.ipv4, data.ipv6], reference);
const payload = Buffer.alloc(140_000);
for (let i = 0; i < payload.length; i++) {
  payload[i] = i % 256;
}
const ordered = [
  { name: "X-First", value: "one" },
  { name: "X-Middle", value: "two" },
  { name: "X-First", value: "three" },
];

async function check(mode) {
  const server = http.createServer();
  const received = once(server, "request");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = http.get({ host: "127.0.0.1", port: server.address().port, agent: false });
  const connected = once(client, "response");
  try {
    const [, outgoing] = await received;
    outgoing.writeHead(201, ordered.flatMap(({ name, value }) => [name, value]));
    outgoing.flushHeaders();
    const [incoming] = await connected;
    const records = responseRecords(incoming, mode !== "buffered");
    if (mode === "buffered") {
      outgoing.end(payload);
    }
    const first = await records.next();
    assert.equal(first.done, false);
    assert.equal(first.value.status, 201);
    assert.deepEqual(first.value.headers.filter(({ name }) => name.startsWith("X-")), ordered);
    if (mode === "buffered") {
      assert.deepEqual(Buffer.from(first.value.bodyBase64, "base64"), payload);
      assert.equal((await records.next()).done, true);
      return;
    }
    assert.equal(first.value.type, "headers");
    // The real responder deliberately holds its body until the reader sees the headers.
    if (mode === "cancelled") {
      const next = records.next();
      const clientError = once(client, "error");
      incoming.destroy(new Error("fixture cancelled"));
      await assert.rejects(next, /fixture cancelled/);
      assert.equal((await clientError)[0].message, "fixture cancelled");
      assert.equal((await records.next()).done, true);
      return;
    }
    outgoing.end(payload);
    const chunks = [];
    let seq = 0;
    let terminal = false;
    for await (const record of records) {
      assert.equal(terminal, false);
      assert.equal(record.type, "bodyDelta");
      assert.equal(record.seq, ++seq);
      if (record.done) {
        assert.equal(record.deltaBase64, "");
        terminal = true;
      } else {
        chunks.push(Buffer.from(record.deltaBase64, "base64"));
      }
    }
    assert.equal(terminal, true);
    assert.deepEqual(Buffer.concat(chunks), payload);
  } finally {
    client.destroy();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

for (const mode of ["buffered", "streamed", "cancelled"]) {
  await check(mode);
}
console.log("Codex guest response framing passed for buffered, streamed, and cancelled input");
