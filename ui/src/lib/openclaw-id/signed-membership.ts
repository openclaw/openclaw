import {
  canonicalize,
  type JsonValue,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { webKitHostWindow } from "../../app/native-webkit-bridge.ts";
import type { AccessRequest } from "../../pages/access/access-host.ts";
import { listen } from "../reactive/listener.ts";

type Statement = {
  method: string;
  params: JsonValue;
  operationId: string;
  expiresAtMs: number;
  target?: { code: string; request: JsonValue; role?: string | null } | null;
};

type DeviceProof = { ed25519: string; mlDsa87: string };

function isNativeSigner(
  value: unknown,
): value is { postMessage(statement: string): Promise<unknown> } {
  return (
    typeof value === "object" &&
    value !== null &&
    "postMessage" in value &&
    typeof value.postMessage === "function"
  );
}

function nativeMembershipHandler(): unknown {
  const handlers = webKitHostWindow()?.webkit?.messageHandlers;
  return handlers && Reflect.get(handlers, "openclawIdSignMembership");
}

export function isNativeMembershipDashboard() {
  return nativeMembershipHandler() !== undefined;
}

function nativeMembershipSigner() {
  const handler = nativeMembershipHandler();
  if (handler === undefined) {
    return undefined;
  }
  if (!isNativeSigner(handler)) {
    throw new Error("Membership approval unavailable");
  }
  const sign = handler.postMessage.bind(handler);
  return async (statement: Statement): Promise<DeviceProof> => {
    const device: unknown = await sign(canonicalize(statement));
    if (
      !device ||
      typeof device !== "object" ||
      !("ed25519" in device) ||
      typeof device.ed25519 !== "string" ||
      !("mlDsa87" in device) ||
      typeof device.mlDsa87 !== "string"
    ) {
      throw new Error("Membership approval unavailable");
    }
    return { ed25519: device.ed25519, mlDsa87: device.mlDsa87 };
  };
}

export async function signedMembership<T>(
  request: AccessRequest,
  method: "openclawId.membership" | "openclawId.enrollment.approve",
  params: Record<string, JsonValue>,
  review?: { request: JsonValue; role?: string },
) {
  const native = nativeMembershipSigner();
  const controller = native ? undefined : globalThis.navigator?.serviceWorker?.controller;
  if (!native && (!controller || new URL(controller.scriptURL).pathname !== "/_loader/sw.js")) {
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
    (params.action === "approve" && !review) ||
    (params.code !== undefined && statement.target?.code !== params.code) ||
    (review &&
      (!statement.target ||
        canonicalize(statement.target.request) !== canonicalize(review.request) ||
        (statement.target.role ?? null) !== (review.role ?? null)))
  ) {
    throw new Error("Membership approval changed");
  }
  const device = native ? await native(statement) : await signWithLoader(controller, statement);
  if (statement.expiresAtMs <= Date.now()) {
    throw new Error("Membership approval expired");
  }
  return request<T>(method, {
    ...params,
    authorization: { operationId: statement.operationId, device },
  });
}

async function signWithLoader(controller: ServiceWorker | undefined | null, statement: Statement) {
  if (!controller || navigator.serviceWorker.controller !== controller) {
    throw new Error("Membership approval unavailable");
  }
  const { port1, port2 } = new MessageChannel();
  const stops: (() => void)[] = [];
  try {
    const result = await new Promise<{
      ok: boolean;
      device?: DeviceProof;
      reason?: string;
    }>((resolve, reject) => {
      const expiry = AbortSignal.timeout(
        Math.max(1, Math.min(120000, statement.expiresAtMs - Date.now())),
      );
      stops.push(
        listen(expiry, "abort", () => reject(new Error("Membership approval expired"))),
        listen(port1, "message", (event) => resolve(event.data)),
        listen(port1, "messageerror", () => reject(new Error("Membership approval unavailable"))),
      );
      port1.start();
      controller.postMessage({ type: "ocl-v2-sign-membership", statement }, [port2]);
    });
    if (!result.ok && result.reason?.startsWith("keys_")) {
      throw Object.assign(new Error(`This browser cannot use its device keys (${result.reason})`), {
        code: "device_keys_unusable",
      });
    }
    if (!result.ok || !result.device || navigator.serviceWorker.controller !== controller) {
      throw new Error("Membership approval expired");
    }
    return result.device;
  } finally {
    for (const stop of stops) {
      stop();
    }
    port1.close();
  }
}
