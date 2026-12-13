// The built CLI and its Node children may contact loopback services, never registries or models.
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";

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
