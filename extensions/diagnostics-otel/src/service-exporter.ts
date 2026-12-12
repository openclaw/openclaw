import dns, { type LookupAddress, type LookupOptions } from "node:dns";
import { readFileSync } from "node:fs";
import type { LookupFunction } from "node:net";
import nodePath from "node:path";
import { normalizeDiagnosticValue } from "openclaw/plugin-sdk/diagnostic-runtime";
import { collectErrorGraphCandidates, readErrorName } from "openclaw/plugin-sdk/error-runtime";
import { createNodeProxyAgent } from "openclaw/plugin-sdk/fetch-runtime";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  OtelHttpAgentFactory,
  OtelHttpAgentOptions,
  OtelSignalIdentifier,
} from "./service-types.js";

const SIGNAL_QUALIFIED_OTLP_PATH_PATTERN = /\/v1\/(traces|metrics|logs)$/iu;
const OTEL_EXPORTER_OTLP_CERTIFICATE_ENV = "OTEL_EXPORTER_OTLP_CERTIFICATE";
const OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE_ENV = "OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE";
const OTEL_EXPORTER_OTLP_CLIENT_KEY_ENV = "OTEL_EXPORTER_OTLP_CLIENT_KEY";

function appendOrReplaceSignalPath(value: string, path: string): string {
  const base = value.replace(/\/+$/u, "");
  return SIGNAL_QUALIFIED_OTLP_PATH_PATTERN.test(base)
    ? base.replace(SIGNAL_QUALIFIED_OTLP_PATH_PATTERN, `/${path}`)
    : `${base}/${path}`;
}

function resolveSharedOtelUrl(endpoint: string, path: string): string {
  const endpointWithoutQueryOrFragment = endpoint.split(/[?#]/, 1)[0] ?? endpoint;
  // Trim path separators here, never slash bytes belonging to a collector query.
  const base = endpointWithoutQueryOrFragment.replace(/\/+$/u, "");
  const matchedSignal = base.match(SIGNAL_QUALIFIED_OTLP_PATH_PATTERN)?.[1];
  const requestedSignal = path.slice(path.lastIndexOf("/") + 1);
  if (matchedSignal?.toLowerCase() === requestedSignal.toLowerCase()) {
    return endpoint === endpointWithoutQueryOrFragment ? base : endpoint;
  }
  if (/[?#]/u.test(endpoint)) {
    const url = new URL(endpoint);
    url.pathname = appendOrReplaceSignalPath(url.pathname, path);
    return url.toString();
  }
  return appendOrReplaceSignalPath(endpoint, path);
}

export function resolveSignalOtelUrl(params: {
  signalEndpoint?: string;
  signalEnvEndpoint?: string;
  sharedEnvEndpoint?: string;
  endpoint?: string;
  path: string;
}): string | undefined {
  const signalEndpoint = normalizeOptionalString(params.signalEndpoint ?? params.signalEnvEndpoint);
  const endpoint = signalEndpoint ?? params.endpoint;
  // OTLP parses nonblank env values verbatim even when explicit config takes precedence.
  const signalEnvEndpoint = readNonBlankString(params.signalEnvEndpoint);
  const sharedEnvEndpoint = readNonBlankString(params.sharedEnvEndpoint);
  const consumedSharedEnvEndpoint = signalEnvEndpoint ? undefined : sharedEnvEndpoint;
  const appendedSharedEnvEndpoint = consumedSharedEnvEndpoint
    ? `${consumedSharedEnvEndpoint}${consumedSharedEnvEndpoint.endsWith("/") ? "" : "/"}${params.path}`
    : undefined;
  const resolvedEndpoint =
    endpoint && URL.canParse(endpoint) && !signalEndpoint
      ? resolveSharedOtelUrl(endpoint, params.path)
      : endpoint;

  for (const candidate of [
    endpoint,
    signalEnvEndpoint ?? sharedEnvEndpoint,
    appendedSharedEnvEndpoint,
    resolvedEndpoint,
  ]) {
    if (candidate && !URL.canParse(candidate)) {
      throw new Error(
        "Configured OpenTelemetry collector endpoint is invalid; check the collector URL",
      );
    }
  }

  return resolvedEndpoint;
}

function readOtelEnvFile(params: {
  signalIdentifier: OtelSignalIdentifier;
  signalSuffix: "CERTIFICATE" | "CLIENT_CERTIFICATE" | "CLIENT_KEY";
  sharedEnvName: string;
  label: string;
}): Buffer | undefined {
  const signalEnvName = `OTEL_EXPORTER_OTLP_${params.signalIdentifier}_${params.signalSuffix}`;
  const filePath =
    readNonBlankString(process.env[signalEnvName]) ??
    readNonBlankString(process.env[params.sharedEnvName]);
  if (!filePath) {
    return undefined;
  }
  try {
    const material = readFileSync(nodePath.resolve(process.cwd(), filePath));
    if (material.length > 0) {
      return material;
    }
  } catch {
    // Never expose certificate paths or silently downgrade to system trust.
  }
  throw new Error(
    `Configured OpenTelemetry ${params.label} file is missing, empty, or unreadable; refusing insecure export`,
  );
}

// libuv runs at most two getaddrinfo calls at once by default, for the whole process, and a
// running one cannot be cancelled. A collector name that hangs in DNS must never hold both, or
// every other lookup in the Gateway queues behind it. So the exporters share one lookup per
// collector hostname, callers stop waiting after a short bound, and each outcome is reused briefly.
const COLLECTOR_LOOKUP_TIMEOUT_MS = 5_000;
const COLLECTOR_LOOKUP_FAILURE_TTL_MS = 5_000;
const COLLECTOR_LOOKUP_SUCCESS_TTL_MS = 30_000;

type CollectorLookupOutcome = { error: NodeJS.ErrnoException } | { addresses: LookupAddress[] };
type CollectorLookup = {
  inFlight?: Promise<CollectorLookupOutcome>;
  cached?: { outcome: CollectorLookupOutcome; expiresAt: number };
};

const collectorLookups = new Map<string, CollectorLookup>();

function lookupCollector(
  hostname: string,
  options: LookupOptions,
): Promise<CollectorLookupOutcome> {
  const entry = collectorLookups.get(hostname) ?? {};
  collectorLookups.set(hostname, entry);
  if (entry.cached && Date.now() < entry.cached.expiresAt) {
    return Promise.resolve(entry.cached.outcome);
  }
  const remember = (outcome: CollectorLookupOutcome) => {
    const ttlMs =
      "error" in outcome ? COLLECTOR_LOOKUP_FAILURE_TTL_MS : COLLECTOR_LOOKUP_SUCCESS_TTL_MS;
    entry.cached = { outcome, expiresAt: Date.now() + ttlMs };
    return outcome;
  };
  // Only collector agents call this, all with net's default options for the same host.
  const inFlight = (entry.inFlight ??= new Promise<CollectorLookupOutcome>((resolve) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      entry.inFlight = undefined;
      resolve(remember(error ? { error } : { addresses }));
    });
  }));
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<CollectorLookupOutcome>((resolve) => {
    timer = setTimeout(() => {
      const message = `getaddrinfo EAI_AGAIN ${hostname} (no answer after ${COLLECTOR_LOOKUP_TIMEOUT_MS}ms)`;
      resolve(
        remember({ error: Object.assign(new Error(message), { code: "EAI_AGAIN", hostname }) }),
      );
    }, COLLECTOR_LOOKUP_TIMEOUT_MS);
    timer.unref();
  });
  return Promise.race([inFlight, timedOut]).finally(() => clearTimeout(timer));
}

const lookupOtelCollector: LookupFunction = (hostname, options, callback) => {
  void lookupCollector(hostname, options).then((outcome) => {
    if ("error" in outcome) {
      callback(outcome.error, "");
    } else if (options.all) {
      callback(null, outcome.addresses);
    } else {
      callback(null, outcome.addresses[0]?.address ?? "", outcome.addresses[0]?.family);
    }
  });
};

export function resolveOtelHttpAgentOptions(params: {
  url: string | undefined;
  signalIdentifier: OtelSignalIdentifier;
}): OtelHttpAgentFactory | OtelHttpAgentOptions | undefined {
  const { url, signalIdentifier } = params;
  const ca = readOtelEnvFile({
    signalIdentifier,
    signalSuffix: "CERTIFICATE",
    sharedEnvName: OTEL_EXPORTER_OTLP_CERTIFICATE_ENV,
    label: "TLS root certificate",
  });
  const cert = readOtelEnvFile({
    signalIdentifier,
    signalSuffix: "CLIENT_CERTIFICATE",
    sharedEnvName: OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE_ENV,
    label: "mTLS client certificate",
  });
  const key = readOtelEnvFile({
    signalIdentifier,
    signalSuffix: "CLIENT_KEY",
    sharedEnvName: OTEL_EXPORTER_OTLP_CLIENT_KEY_ENV,
    label: "mTLS client private key",
  });
  if ((cert === undefined) !== (key === undefined)) {
    throw new Error(
      "Configured OpenTelemetry mTLS requires both a client certificate and private key; refusing insecure export",
    );
  }
  if (!url) {
    return undefined;
  }
  const agentOptions: OtelHttpAgentOptions = {
    keepAlive: true,
    ...(ca !== undefined ? { ca } : {}),
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
  };
  try {
    const agent = createNodeProxyAgent({ mode: "env", targetUrl: url, agentOptions });
    if (agent) {
      return () => agent;
    }
  } catch {
    throw new Error("Configured telemetry proxy is invalid or unsupported; refusing direct export");
  }
  // The exporter builds its own http(s).Agent from these options and drops TLS material for http:.
  return { ...agentOptions, lookup: lookupOtelCollector };
}

export function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function errorCategory(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.name === "string" && err.name.trim()) {
      return normalizeDiagnosticValue(err.name, "Error");
    }
    return normalizeDiagnosticValue(typeof err, "unknown");
  } catch {
    return "unknown";
  }
}

export function readErrorCode(err: unknown): string | number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? code : undefined;
}

export function findOtlpExporterError(reason: unknown): object | undefined {
  for (const candidate of collectErrorGraphCandidates(reason, (current) =>
    Array.isArray(current)
      ? current
      : [
          current.cause,
          current.reason,
          current.original,
          current.error,
          ...(Array.isArray(current.errors) ? current.errors : []),
        ],
  )) {
    if (
      readErrorName(candidate) === "OTLPExporterError" &&
      candidate &&
      typeof candidate === "object"
    ) {
      return candidate;
    }
  }
  return undefined;
}
