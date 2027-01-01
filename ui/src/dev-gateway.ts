import { isRemoteControlUiIngress } from "./app/remote-ingress.ts";

export type ControlUiDevGateway = {
  gatewayUrl: string;
  proxyPath: string;
};

declare global {
  var OPENCLAW_UI_DEV_GATEWAY: ControlUiDevGateway | undefined;
  var OPENCLAW_UI_DEV_SERVER: boolean | undefined;
}

export function configuredUiDevGateway(): ControlUiDevGateway | undefined {
  const configured = globalThis.OPENCLAW_UI_DEV_GATEWAY;
  return configured && !isRemoteControlUiIngress() ? configured : undefined;
}

export function isConfiguredUiDevGateway(url: string): boolean {
  const configured = configuredUiDevGateway();
  if (!configured) {
    return false;
  }
  return URL.parse(url)?.href.replace(/\/$/u, "") === configured.gatewayUrl;
}

export function uiDevGatewayResourceBasePath(): string | undefined {
  const configured = configuredUiDevGateway();
  return configured
    ? `${configured.proxyPath}${new URL(configured.gatewayUrl).pathname.replace(/\/$/u, "")}`
    : undefined;
}

export function gatewayWebSocketTransportUrl(url: string): string {
  const configured = configuredUiDevGateway();
  if (!configured || !isConfiguredUiDevGateway(url)) {
    return url;
  }
  const transport = new URL(`${configured.proxyPath}${new URL(url).pathname}`, location.href);
  transport.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return transport.href;
}

export function hasSameOriginGatewayTransport(url: string): boolean {
  try {
    const transport = new URL(gatewayWebSocketTransportUrl(url), location.href);
    transport.protocol = transport.protocol.replace(/^ws/u, "http");
    return transport.origin === location.origin;
  } catch {
    return false;
  }
}

export function uiDevGatewayResourceUrl(value: string): string {
  const configured = configuredUiDevGateway();
  if (!configured || value.startsWith(`${configured.proxyPath}/`)) {
    return value;
  }
  const gateway = new URL(configured.gatewayUrl.replace(/^ws/u, "http"));
  const resource = URL.parse(value, gateway);
  return resource?.origin === gateway.origin
    ? `${configured.proxyPath}${resource.pathname}${resource.search}${resource.hash}`
    : value;
}
