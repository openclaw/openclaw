import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAdvertisedLanHostCore } from "../infra/advertised-lan-host.js";
import {
  pickBestEffortPrimaryLanIPv4,
  pickBestEffortPrimaryTailnetIPv4,
} from "../infra/network-discovery-display.js";
import { normalizeControlUiBasePath } from "./control-ui-shared.js";
import { isValidIPv4 } from "./net.js";

type ControlUiLinkParams = {
  port: number;
  bind?: "auto" | "lan" | "loopback" | "custom" | "tailnet";
  customBindHost?: string;
  basePath?: string;
  tlsEnabled?: boolean;
};

type ControlUiLinks = { httpUrl: string; wsUrl: string };

export function resolveControlUiLinks(
  params: ControlUiLinkParams & { advertisedLanHost?: string | null },
): ControlUiLinks {
  const port = params.port;
  const bind = params.bind ?? "loopback";
  const customBindHost = params.customBindHost?.trim();
  const advertisedLanHost = normalizeOptionalString(params.advertisedLanHost);
  const tailnetIPv4 = pickBestEffortPrimaryTailnetIPv4();
  const host = (() => {
    if (bind === "custom" && customBindHost && isValidIPv4(customBindHost)) {
      return customBindHost;
    }
    if (bind === "tailnet" && tailnetIPv4) {
      return tailnetIPv4;
    }
    if (bind === "lan") {
      return advertisedLanHost ?? pickBestEffortPrimaryLanIPv4() ?? "127.0.0.1";
    }
    return "127.0.0.1";
  })();
  const basePath = normalizeControlUiBasePath(params.basePath);
  const httpScheme = params.tlsEnabled === true ? "https" : "http";
  const wsScheme = params.tlsEnabled === true ? "wss" : "ws";
  return {
    httpUrl: `${httpScheme}://${host}:${port}${basePath}/`,
    wsUrl: `${wsScheme}://${host}:${port}${basePath}`,
  };
}

export function isControlUiTunnelUrl(httpUrl: string): boolean {
  return new URL(httpUrl).hostname === "127.0.0.1";
}

export async function resolveAdvertisedControlUiLinks(
  params: ControlUiLinkParams,
): Promise<ControlUiLinks> {
  const advertisedLanHost =
    params.bind === "lan" ? await resolveAdvertisedLanHostCore().catch(() => null) : null;
  return resolveControlUiLinks({
    ...params,
    advertisedLanHost,
  });
}

export function resolveLocalControlUiProbeLinks(params: ControlUiLinkParams): ControlUiLinks {
  return resolveControlUiLinks({
    ...params,
    bind: "loopback",
  });
}
