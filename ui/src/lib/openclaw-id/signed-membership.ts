import {
  canonicalize,
  type JsonValue,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { AccessRequest } from "../../pages/access/access-host.ts";

type Statement = {
  method: string;
  params: JsonValue;
  operationId: string;
  expiresAtMs: number;
  target?: { code: string; request: JsonValue; role?: string | null } | null;
};
export async function signedMembership<T>(
  request: AccessRequest,
  method: "openclawId.membership" | "openclawId.enrollment.approve",
  params: Record<string, JsonValue>,
  review?: { request: JsonValue; role?: string },
) {
  const controller = globalThis.navigator?.serviceWorker?.controller;
  if (!controller || new URL(controller.scriptURL).pathname !== "/_loader/sw.js") {
    return request<T>(method, params);
  }
  const { statement } = await request<{ statement: Statement }>("openclawId.membership", {
    action: "prepare",
    method,
    params,
  });
  if (
    !statement ||
    statement.method !== method ||
    canonicalize(statement.params) !== canonicalize(params) ||
    statement.expiresAtMs <= Date.now() ||
    (params.code !== undefined && statement.target?.code !== params.code) ||
    (review &&
      (!statement.target ||
        canonicalize(statement.target.request) !== canonicalize(review.request) ||
        (statement.target.role ?? null) !== (review.role ?? null)))
  ) {
    throw new Error("Membership approval changed");
  }
  const { port1, port2 } = new MessageChannel();
  try {
    const result = await new Promise<{
      ok: boolean;
      device?: { ed25519: string; mlDsa87: string };
    }>((resolve, reject) => {
      const expiry = AbortSignal.timeout(
        Math.max(1, Math.min(120000, statement.expiresAtMs - Date.now())),
      );
      expiry.addEventListener("abort", () => reject(expiry.reason), { once: true });
      port1.addEventListener("message", (event) => resolve(event.data), { once: true });
      port1.addEventListener(
        "messageerror",
        () => reject(new Error("Membership approval unavailable")),
        { once: true },
      );
      port1.start();
      controller.postMessage({ type: "ocl-v2-sign-membership", statement }, [port2]);
    });
    if (
      !result.ok ||
      !result.device ||
      navigator.serviceWorker.controller !== controller ||
      statement.expiresAtMs <= Date.now()
    ) {
      throw new Error("Membership approval expired");
    }
    return await request<T>(method, {
      ...params,
      authorization: { operationId: statement.operationId, device: result.device },
    });
  } finally {
    port1.close();
  }
}
