import { Agent, request } from "node:https";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR } from "./native-hook-relay-transport-error.js";
import type {
  InvokeNativeHookRelayParams,
  NativeHookRelayProcessResponse,
} from "./native-hook-relay-types.js";

const MAX_CREDENTIAL_BYTES = 16_384;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REJECTION_BYTES = 1024;

/** Read a dedicated credential, never a Gateway config or shared state database. */
export async function invokeRemoteNativeHookRelay(
  credentialPath: string,
  params: InvokeNativeHookRelayParams,
  signal: AbortSignal,
): Promise<NativeHookRelayProcessResponse> {
  let credential: { url: string; token: string };
  try {
    const { buffer } = await readRegularFile({
      filePath: credentialPath,
      maxBytes: MAX_CREDENTIAL_BYTES,
    });
    credential = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("Invalid native hook callback credential");
  }
  if (
    !credential ||
    typeof credential.url !== "string" ||
    typeof credential.token !== "string" ||
    !credential.token
  ) {
    throw new Error("Invalid native hook callback credential");
  }
  let url: URL;
  try {
    url = new URL(credential.url);
  } catch {
    throw new Error("Invalid native hook callback URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Native hook callback requires an HTTPS URL without credentials or query");
  }
  signal.throwIfAborted();
  const body = JSON.stringify(params);
  // Node applies NODE_USE_ENV_PROXY to its global agent only, and `agent: false` bypasses it.
  // In a sandbox whose only egress is an explicit proxy, honor the switch on a fresh agent that
  // never pools, so the relay still owns its one socket. TLS stays end to end through CONNECT.
  const agent =
    process.env.NODE_USE_ENV_PROXY === "1"
      ? new Agent({ keepAlive: false, maxSockets: 1, proxyEnv: process.env })
      : false;
  return await new Promise((resolve, reject) => {
    let outcome:
      | { ok: true; value: NativeHookRelayProcessResponse }
      | { ok: false; error: Error }
      | undefined;
    const fail = (message: string) => {
      outcome ??= { ok: false, error: new Error(message) };
      req.destroy();
    };
    // Node's HTTPS client verifies certificates, honors NODE_EXTRA_CA_CERTS, and
    // does not follow redirects. A relay credential never leaves this endpoint.
    const req = request(
      url,
      {
        method: "POST",
        // The cold relay owns this socket through close, never an idle pooled connection.
        agent,
        signal,
        headers: {
          authorization: `Bearer ${credential.token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.on("error", () => fail("Native hook callback response failed"));
        if (res.statusCode !== 200) {
          const rejected = `Native hook callback rejected (${res.statusCode ?? 0})`;
          if (res.statusCode !== 500) {
            fail(rejected);
            return;
          }
          // Only the fixed terminal-transport marker crosses; any other body stays opaque.
          let rejection = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            rejection += chunk;
            if (rejection.length > MAX_REJECTION_BYTES) {
              fail(rejected);
            }
          });
          res.on("end", () => {
            let terminal = false;
            try {
              terminal = JSON.parse(rejection)?.error === NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR;
            } catch {
              // An unreadable rejection is an ordinary one.
            }
            fail(terminal ? NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR : rejected);
          });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            fail("Native hook callback response too large");
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const decoded = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const result = decoded?.result;
            if (
              decoded?.ok !== true ||
              !result ||
              typeof result.stdout !== "string" ||
              typeof result.stderr !== "string" ||
              !Number.isInteger(result.exitCode)
            ) {
              throw new Error("Invalid response");
            }
            outcome ??= { ok: true, value: result };
          } catch {
            fail("Invalid native hook callback response");
          }
        });
      },
    );
    // Do not surface URLs, headers, or a server-supplied error containing secrets.
    req.on("error", () => fail("Native hook callback connection failed"));
    // An error or response end does not yet prove the owned socket closed.
    req.once("close", () => {
      if (agent) {
        agent.destroy();
      }
      if (outcome?.ok) {
        resolve(outcome.value);
      } else {
        reject(outcome?.error ?? new Error("Native hook callback connection failed"));
      }
    });
    req.end(body);
  });
}
