import { isDeepStrictEqual } from "node:util";
import {
  DEVICE_MAIL_RELAY_TIMEOUT_MS,
  verifyDiscoveryRequest,
  deviceMailRoute,
  type DeviceMailRequest,
  type SignedStatement,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { readResponseWithLimit } from "../../infra/http-response-body.js";

export async function relayDeviceMail(params: {
  baseUrl: string;
  clawId: string;
  request: DeviceMailRequest;
  activeCertificates: SignedStatement<"OwnerDeviceCert">[];
  stillAuthorized: () => Promise<boolean>;
  signal?: AbortSignal;
}) {
  const r = params.request;
  if (
    typeof r.body !== "string" ||
    Buffer.byteLength(r.body) > 65_536 ||
    typeof r.idToken !== "string" ||
    r.idToken.length > 16_384 ||
    !r.idToken ||
    typeof r.signature !== "string" ||
    r.signature.length > 2_048 ||
    !params.activeCertificates.some((cert) => isDeepStrictEqual(cert, r.certificate))
  ) {
    throw new Error("an active owner device and bounded signed request are required");
  }
  const route = deviceMailRoute(r.operation, params.clawId, r.after);
  if (route.method === "GET" && r.body !== "") {
    throw new Error("a mailbox read has no body");
  }
  const bytes = new TextEncoder().encode(r.body);
  const verified = await verifyDiscoveryRequest(
    { ...route, body: bytes },
    r.signature,
    Math.floor(Date.now() / 1000),
  );
  if (!verified.ok || verified.keyid !== r.certificate.body.device_pub) {
    throw new Error("request must be signed by this active owner device");
  }
  const headers = {
    authorization: `Bearer ${r.idToken}`,
    "openclaw-signature": r.signature,
    "openclaw-owner-certificate": JSON.stringify(r.certificate).replace(
      /[^\x20-\x7e]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
    "content-type": "application/json",
  };
  if (!(await params.stillAuthorized()) || params.signal?.aborted) {
    throw new Error("the owner device is no longer active");
  }
  const deadline = AbortSignal.timeout(
    resolveTimeoutMs("gateway.device-mail-relay.relay-device-mail", DEVICE_MAIL_RELAY_TIMEOUT_MS),
  );
  const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  const bodyTimeoutMs = resolveTimeoutMs("gateway.device-mail-relay.relay-device-mail", 5_000);
  const response = await fetch(`${params.baseUrl.replace(/\/+$/, "")}${route.path}`, {
    method: route.method,
    headers,
    redirect: "error",
    ...(route.method === "POST" ? { body: r.body } : {}),
    signal,
  });
  const body = (
    await readResponseWithLimit(response, 1_048_576, {
      signal,
      timeoutMs: bodyTimeoutMs,
    })
  ).toString("utf8");
  return { status: response.status, body };
}
