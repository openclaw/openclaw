// The built CLI and its Node children may contact loopback services, never registries or models.
import { createHash } from "node:crypto";
import dns from "node:dns";
import { readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

function assertLocal(host) {
  if (host && !["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error("External network disabled in the local embedding upgrade fixture: " + host);
  }
}
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [options, host] = Array.isArray(args[0]) ? args[0] : args;
  assertLocal(
    typeof options === "object" ? options.host : typeof host === "string" ? host : undefined,
  );
  return Reflect.apply(connect, this, args);
};
// Guard explicit DNS resolution before the product's guarded fetch opens its socket.
for (const api of [dns, dns.promises]) {
  const lookup = api.lookup;
  api.lookup = function (host, ...rest) {
    assertLocal(host);
    return Reflect.apply(lookup, this, [host, ...rest]);
  };
}
syncBuiltinESMExports();

if (process.env.OPENCLAW_TEST_RELEASED_MODEL) {
  const { dist, source, contents } = JSON.parse(process.env.OPENCLAW_TEST_RELEASED_MODEL);
  const catalog = readdirSync(dist)
    .filter((name) => name.startsWith("defaults-") && name.endsWith(".mjs"))
    .map((name) => path.join(dist, name))
    .find((file) => readFileSync(file, "utf8").includes(source));
  if (!catalog) {
    throw new Error("Missing released model catalog in the isolated CLI fixture");
  }
  const recipe = Object.values(await import(pathToFileURL(catalog).href)).find(
    (value) => value?.source === source,
  );
  if (!recipe) {
    throw new Error("Missing released model recipe in the isolated CLI fixture");
  }
  recipe.sha256 = createHash("sha256").update(contents).digest("hex");
  recipe.sizeBytes = Buffer.byteLength(contents);
}
