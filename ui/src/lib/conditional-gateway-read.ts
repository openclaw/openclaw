import type { ConditionalGatewayResponse } from "../../../packages/gateway-protocol/src/schema/conditional-response.js";
import { CONDITIONAL_GATEWAY_READ_CAPABILITY } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import type { GatewayBrowserClient, GatewayHelloOk } from "../api/gateway.ts";

export function reconnectReadScope(
  client: GatewayBrowserClient,
  hello: GatewayHelloOk | null | undefined,
): string | undefined {
  const bootId = hello?.server?.bootId;
  const auth = hello?.auth;
  if (
    !bootId ||
    !auth?.recoveryScope ||
    !client.gatewayUrl ||
    !hello.features?.capabilities?.includes(CONDITIONAL_GATEWAY_READ_CAPABILITY)
  ) {
    return undefined;
  }
  return JSON.stringify([
    client.gatewayUrl,
    bootId,
    auth.recoveryScope,
    auth.role,
    auth.scopes?.toSorted(),
  ]);
}

/** One bounded receipt per page owner. It cannot publish before an authorized reply. */
export class ConditionalGatewayRead<T extends object> {
  private held?: { scope: string; key: string; epoch: unknown; value: T; validator: string };
  private generation = 0;

  clear(): void {
    this.held = undefined;
    this.generation++;
  }

  async read(options: {
    client: GatewayBrowserClient;
    method: "config.get" | "plugins.list" | "tools.effective";
    params: Record<string, unknown>;
    scope: string | undefined;
    key?: string;
    epoch: unknown;
    isCurrent: () => boolean;
    signal?: AbortSignal;
  }): Promise<T> {
    const { client, method, params, scope, epoch, isCurrent, signal, key = "" } = options;
    const generation = ++this.generation;
    const held = this.held;
    if (held && (held.scope !== scope || held.key !== key)) {
      this.held = undefined;
    }
    const candidate = held === this.held && held?.epoch !== epoch ? held : undefined;
    type Response = T | ConditionalGatewayResponse<T>;
    const request =
      scope === undefined ? params : { ...params, ifResponse: candidate?.validator ?? "" };
    const response = await (signal
      ? client.request<Response>(method, request, { signal })
      : client.request<Response>(method, request));
    if (!isCurrent() || signal?.aborted || generation !== this.generation) {
      throw new Error("Gateway read was superseded.");
    }
    if (
      scope === undefined ||
      !("validator" in response) ||
      typeof response.validator !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(response.validator)
    ) {
      this.held = undefined;
      return response as T;
    }
    const envelope = response as ConditionalGatewayResponse<T>;
    const value =
      "unchanged" in envelope
        ? envelope.validator === candidate?.validator
          ? candidate?.value
          : undefined
        : envelope.value;
    if (!value) {
      this.held = undefined;
      throw new Error("Gateway returned an unmatched response validator.");
    }
    this.held = { scope, key, epoch, validator: envelope.validator, value };
    return value;
  }
}
