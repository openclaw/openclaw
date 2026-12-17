import { z } from "zod";
import { safeParseJsonWithSchema } from "../utils/zod-parse.js";

export type TailscaleStatusCommandResult = {
  code: number | null;
  stdout: string;
};

export type TailscaleStatusCommandRunner = (
  argv: string[],
  opts: { timeoutMs: number },
) => Promise<TailscaleStatusCommandResult>;

const TAILSCALE_STATUS_COMMAND_CANDIDATES = [
  "tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

const TailscaleStatusSchema = z.object({
  Self: z
    .object({
      DNSName: z.string().optional(),
      TailscaleIPs: z.array(z.string()).optional(),
    })
    .optional(),
});

const TailscaleServeTcpHandlerSchema = z.object({
  HTTPS: z.boolean().optional(),
});

const TailscaleServeWebServerSchema = z.object({
  Handlers: z.record(
    z.string(),
    z.object({
      Proxy: z.string().optional(),
    }),
  ),
});

const TailscaleServeConfigSchema = z.object({
  TCP: z.record(z.string(), TailscaleServeTcpHandlerSchema).optional(),
  Web: z.record(z.string(), TailscaleServeWebServerSchema).optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).optional(),
});

function parsePossiblyNoisyStatus<T>(schema: z.ZodType<T>, raw: string): T | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return null;
  }
  return safeParseJsonWithSchema(schema, raw.slice(start, end + 1));
}

function parseLoopbackProxyPort(proxy: string, forAdoption: boolean): number | null {
  if (forAdoption) {
    const match = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\/?$/.exec(proxy);
    return match ? Number(match[1]) : null;
  }
  const trimmed = proxy.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  const normalized = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  const parsed = URL.parse(normalized);
  if (!parsed) {
    return null;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!(host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host))) {
    return null;
  }
  const port = Number.parseInt(parsed.port, 10);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

export function extractTailscaleServeGatewayUrls(
  raw: string,
  gatewayPort: number,
  forAdoption = false,
): string[] | null {
  const config = parsePossiblyNoisyStatus(TailscaleServeConfigSchema, raw);
  if (!config) {
    return null;
  }
  const web = Object.entries(config.Web ?? {});
  const urls = new Set<string>();
  for (const [hostPort, webServer] of web) {
    const handler = webServer.Handlers["/"];
    if (
      (!forAdoption && config.AllowFunnel?.[hostPort]) ||
      (forAdoption && Object.keys(webServer.Handlers).length !== 1) ||
      !handler?.Proxy ||
      parseLoopbackProxyPort(handler.Proxy, forAdoption) !== gatewayPort
    ) {
      continue;
    }
    const endpoint = URL.parse(`https://${hostPort}`);
    if (!endpoint) {
      continue;
    }
    const exclusive =
      !forAdoption ||
      web.filter(([other]) => URL.parse(`https://${other}`)?.port === endpoint.port).length === 1;
    if (config.TCP?.[endpoint.port || "443"]?.HTTPS === true && exclusive) {
      urls.add(`wss://${endpoint.host}`);
    }
  }
  return [...urls].toSorted();
}

async function runTailscaleCommandCandidates<T>(
  args: readonly string[],
  runCommandWithTimeout: TailscaleStatusCommandRunner | undefined,
  handleResult: (result: TailscaleStatusCommandResult) => T | undefined,
): Promise<T | undefined> {
  if (!runCommandWithTimeout) {
    return undefined;
  }
  for (const candidate of TAILSCALE_STATUS_COMMAND_CANDIDATES) {
    try {
      const result = await runCommandWithTimeout([candidate, ...args], {
        timeoutMs: 5000,
      });
      const matched = handleResult(result);
      if (matched !== undefined) {
        return matched;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Reads backend state without changing connectivity or Serve configuration. */
export async function inspectTailscaleBackendStateWithRunner(
  runCommandWithTimeout: TailscaleStatusCommandRunner,
): Promise<{ status: "ok"; state: string } | { status: "unavailable" | "invalid" }> {
  let invalid = false;
  const schema = z.object({ BackendState: z.string().min(1) });
  const matched = await runTailscaleCommandCandidates(
    ["status", "--json"],
    runCommandWithTimeout,
    (result) => {
      // Logged-out backends can report valid status JSON with a nonzero exit.
      const parsed = parsePossiblyNoisyStatus(schema, result.stdout);
      if (parsed) {
        return { status: "ok" as const, state: parsed.BackendState };
      }
      invalid ||= result.code === 0;
      return undefined;
    },
  );
  return matched ?? { status: invalid ? "invalid" : "unavailable" };
}

export async function inspectTailscaleServeGatewayUrlsWithRunner(
  gatewayPort: number,
  runCommandWithTimeout?: TailscaleStatusCommandRunner,
  forAdoption = false,
): Promise<{ status: "ok"; urls: string[] } | { status: "unavailable" } | { status: "invalid" }> {
  let sawValidStatus = false;
  let sawInvalidStatus = false;
  const matched = await runTailscaleCommandCandidates(
    ["serve", "status", "--json"],
    runCommandWithTimeout,
    (result) => {
      if (result.code !== 0 || !result.stdout.trim()) {
        return undefined;
      }
      const urls = extractTailscaleServeGatewayUrls(result.stdout, gatewayPort, forAdoption);
      if (!urls) {
        sawInvalidStatus = true;
        return undefined;
      }
      sawValidStatus = true;
      return urls.length > 0 ? { status: "ok" as const, urls } : undefined;
    },
  );
  if (matched) {
    return matched;
  }
  if (sawValidStatus) {
    return { status: "ok", urls: [] };
  }
  return { status: sawInvalidStatus ? "invalid" : "unavailable" };
}

export function resolveTailscalePublishedHost(params: {
  tailscaleMode: string;
  tailnetHost: string | null;
  /** @deprecated Managed Gateway ingress no longer supports named Services. */
  serviceName?: string | null;
}): string | null {
  const tailnetHost = params.tailnetHost?.trim();
  if (!tailnetHost) {
    return null;
  }
  const serviceName =
    params.tailscaleMode === "serve" ? params.serviceName?.trim() || undefined : undefined;
  if (!serviceName) {
    return tailnetHost;
  }
  if (/^[\d.:]+$/.test(tailnetHost)) {
    return null;
  }
  const bareServiceName = serviceName.replace(/^svc:/, "");
  const tailnetSuffix = tailnetHost.split(".").slice(1).join(".");
  return tailnetSuffix ? `${bareServiceName}.${tailnetSuffix}` : null;
}

export async function resolveTailnetHostWithRunner(
  runCommandWithTimeout?: TailscaleStatusCommandRunner,
): Promise<string | null> {
  return (
    (await runTailscaleCommandCandidates(["status", "--json"], runCommandWithTimeout, (result) => {
      if (result.code !== 0) {
        return undefined;
      }
      const raw = result.stdout.trim();
      if (!raw) {
        return undefined;
      }
      const parsed = parsePossiblyNoisyStatus(TailscaleStatusSchema, raw);
      const dns = parsed?.Self?.DNSName;
      const host = dns && dns.length > 0 ? dns.replace(/\.$/, "") : parsed?.Self?.TailscaleIPs?.[0];
      return host || undefined;
    })) ?? null
  );
}

export async function resolveTailscaleServeGatewayUrlsWithRunner(
  gatewayPort: number,
  runCommandWithTimeout?: TailscaleStatusCommandRunner,
): Promise<string[]> {
  const inspection = await inspectTailscaleServeGatewayUrlsWithRunner(
    gatewayPort,
    runCommandWithTimeout,
  );
  return inspection.status === "ok" ? inspection.urls : [];
}
