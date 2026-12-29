import { execFileSync, spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it.each([
  { debug: undefined, enabled: true },
  { debug: "", enabled: false },
])("honors the native conformance debug setting ($debug)", ({ debug, enabled }) => {
  const env: NodeJS.ProcessEnv = { ...process.env, BCT: "1" };
  if (debug === undefined) {
    delete env.DEBUG;
  } else {
    env.DEBUG = debug;
  }
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'await import("@homebridge/ciao/native.js");'],
    { env, encoding: "utf8", timeout: 10_000 },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr.includes("Loading ciao v")).toBe(enabled);
});

it("loads Ciao without process patches and isolates responder diagnostics", () => {
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
import { createRequire } from "node:module";
await import("node:worker_threads");
const before = {
  emit: process.emit,
  exit: process.exit,
  cwd: process.cwd,
  chdir: process.chdir,
  prepareStackTrace: Error.prepareStackTrace,
  log: console.log,
  warn: console.warn,
  error: console.error,
};
const ciao = await import("@homebridge/ciao/native.js");
assert.equal(ciao.getResponder, createRequire(import.meta.url)("@homebridge/ciao/native.js").getResponder);
const { MDNSServer } = await import("@homebridge/ciao/lib/MDNSServer.js");
const server = new MDNSServer(
  { handleQuery() {}, handleResponse() {} },
  { interface: "127.0.0.1" },
);
const binding = server.bind();
server.shutdown();
await binding;
assert.deepEqual([...server.getBoundInterfaceNames()], []);
const alphaMessages = [];
const betaMessages = [];
const logger = (messages) => {
  const destination = {
    log: (...values) => messages.push(values),
    warn: (...values) => messages.push(values),
    error: (...values) => messages.push(values),
  };
  return Object.assign(destination, { sink: { destination } });
};
// Restrict discovery to loopback; the reserved address exercises the logger.
// Disabling both address families avoids opening multicast sockets.
const loopback = { interface: "127.0.0.1", advertiseIpv4: false, advertiseIpv6: false };
const shared = ciao.getResponder(loopback);
const options = { ...loopback, interface: [loopback.interface, "192.0.2.1"] };
const { NetworkManager } = await import("@homebridge/ciao/lib/NetworkManager.js");
const networkMessages = [];
const network = new NetworkManager({ interface: options.interface, logger: logger(networkMessages) });
try {
  await network.waitForInit();
  assert.equal(networkMessages.length, 1);
  assert.match(networkMessages[0][0], /couldn't find a matching interface/);
} finally {
  network.shutdown();
}
const alpha = ciao.getResponder({ ...options, logger: logger(alphaMessages) });
const beta = ciao.getResponder({ ...options, logger: logger(betaMessages) });
assert.notEqual(alpha, beta);
assert.equal(alphaMessages.length, 1);
assert.equal(betaMessages.length, 1);
assert.match(alphaMessages[0][0], /couldn't find a matching interface/);
assert.match(betaMessages[0][0], /couldn't find a matching interface/);
const service = alpha.createService({ name: "fixture", type: "openclaw-gw", port: 18789 });
assert.equal(service.getFQDN(), "fixture._openclaw-gw._tcp.local.");
service.updatePort(18790);
assert.equal(service.getPort(), 18790);
service.updateTxt({ transport: "gateway" }, true);
await service.destroy();
assert.equal(service.isDestroyed(), true);
await Promise.all([alpha.shutdown(), beta.shutdown()]);
const again = ciao.getResponder(loopback);
assert.equal(again, shared);
await shared.shutdown();
await again.shutdown();
const replacement = ciao.getResponder(loopback);
assert.notEqual(replacement, shared);
await replacement.shutdown();
assert.equal(process.emit, before.emit);
assert.equal(process.exit, before.exit);
assert.equal(process.cwd, before.cwd);
assert.equal(process.chdir, before.chdir);
assert.equal(Error.prepareStackTrace, before.prepareStackTrace);
assert.equal(console.log, before.log);
assert.equal(console.warn, before.warn);
assert.equal(console.error, before.error);
console.log("ciao import, logger isolation, and service lifecycle passed");`,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(output.trim()).toBe("ciao import, logger isolation, and service lifecycle passed");
});
