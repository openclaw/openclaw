// Public certificate inspection is read-only; server startup alone provisions TLS material.
import { X509Certificate } from "node:crypto";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import { ensureDurableDirectory, publishFileExclusive } from "@openclaw/fs-safe/durability";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeTlsFingerprint } from "../../../packages/gateway-client/src/client-address-utils.js";
import type { GatewayTlsConfig } from "../../config/types.gateway.js";
import { runExec } from "../../process/exec.js";
import { CONFIG_DIR, resolveUserPath, shortenHomeInString } from "../../utils.js";
import { readFileDescriptorBounded } from "../boundary-file-read.js";
import { canonicalPathFromExistingAncestor, pathExists } from "../fs-safe.js";
import { resolveSystemBin } from "../resolve-system-bin.js";

const GATEWAY_TLS_CERT_GENERATION_TIMEOUT_MS = 30_000;
// Leaf material may include a certificate chain; CA bundles retain their separate contract.
const MAX_TLS_LEAF_FILE_BYTES = 64 * 1024;
const ANY_EXTENDED_KEY_USAGE_OID = "2.5.29.37.0";

function intersectExtendedKeyUsage(
  current: string[] | undefined,
  next: string[] | undefined,
): string[] | undefined {
  if (!next || next.includes(ANY_EXTENDED_KEY_USAGE_OID)) {
    return current;
  }
  if (!current || current.includes(ANY_EXTENDED_KEY_USAGE_OID)) {
    return [...next];
  }
  const allowed = new Set(next);
  return current.filter((oid) => allowed.has(oid));
}

function splitCertificateBundle(bundle: string): string[] {
  const [, ...blocks] = bundle
    .replace(/^\uFEFF/u, "")
    .split(/^-----BEGIN (?=(?:TRUSTED |X509 )?CERTIFICATE-----)/mu);
  return blocks.map((block) => `-----BEGIN ${block}`);
}

async function readTlsLeafFile(filePath: string): Promise<string> {
  // Follow configured certificate/key symlinks, then bound reads on the opened descriptor.
  const file = await fs.open(filePath, "r");
  try {
    return (await readFileDescriptorBounded(file.fd, MAX_TLS_LEAF_FILE_BYTES)).toString("utf8");
  } finally {
    await file.close();
  }
}

type GatewayTlsLog = {
  info?: (message: string) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
};

type GatewayTlsDegradationReason =
  | "atomic hard-link publication unavailable"
  | "directory durability unavailable";

async function publishGeneratedTlsOutput(
  stagedPath: string,
  finalPath: string,
): Promise<GatewayTlsDegradationReason[]> {
  const degradationReasons: GatewayTlsDegradationReason[] = [];
  const stagedHandle = await fs.open(stagedPath, "r+");
  let stagedIdentity: BigIntStats;
  try {
    await stagedHandle.sync();
    stagedIdentity = await stagedHandle.stat({ bigint: true });
  } finally {
    await stagedHandle.close();
  }
  const publication = await publishFileExclusive({
    sourcePath: stagedPath,
    targetPath: finalPath,
    expectedSourceIdentity: stagedIdentity,
    strategy: "link-or-copy",
  });
  if (publication.method === "exclusive-copy") {
    degradationReasons.push("atomic hard-link publication unavailable");
  }
  if (publication.directorySync.status === "unsupported") {
    degradationReasons.push("directory durability unavailable");
  }
  return degradationReasons;
}

// Gateway TLS runtime carries loaded cert material plus the normalized SHA-256
// fingerprint advertised to clients.
export type GatewayTlsRuntime = {
  enabled: boolean;
  certPath?: string;
  keyPath?: string;
  caPath?: string;
  fingerprintSha256?: string;
  tlsOptions?: tls.TlsOptions;
  error?: string;
};

async function generateSelfSignedCert(params: {
  certPath: string;
  keyPath: string;
  log?: GatewayTlsLog;
}): Promise<void> {
  const certDir = await canonicalPathFromExistingAncestor(path.dirname(params.certPath));
  const keyDir = await canonicalPathFromExistingAncestor(path.dirname(params.keyPath));
  const certDirectory = await ensureDurableDirectory({ directoryPath: certDir });
  const keyDirectory =
    keyDir === certDir ? certDirectory : await ensureDurableDirectory({ directoryPath: keyDir });
  const opensslBin = resolveSystemBin("openssl");
  if (!opensslBin) {
    throw new Error(
      "openssl not found in trusted system directories. Install it in an OS-managed location.",
    );
  }
  const certStageDir = await fs.mkdtemp(path.join(certDir, ".openclaw-gateway-tls-cert-"));
  const stagedCertPath = path.join(certStageDir, "cert.pem");
  let keyStageDir: string | undefined;
  try {
    keyStageDir = await fs.mkdtemp(path.join(keyDir, ".openclaw-gateway-tls-key-"));
    const stagedKeyPath = path.join(keyStageDir, "key.pem");
    await Promise.all([fs.chmod(certStageDir, 0o700), fs.chmod(keyStageDir, 0o700)]);
    // OpenSSL never sees the configured final paths, so timeout and generation
    // failures cannot strand a half-written certificate pair there.
    await runExec(
      opensslBin,
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "3650",
        "-nodes",
        "-keyout",
        stagedKeyPath,
        "-out",
        stagedCertPath,
        "-subj",
        "/CN=openclaw-gateway",
      ],
      {
        logOutput: false,
        timeoutMs: GATEWAY_TLS_CERT_GENERATION_TIMEOUT_MS,
      },
    );
    await Promise.all([fs.chmod(stagedKeyPath, 0o600), fs.chmod(stagedCertPath, 0o600)]);
    const [cert, key] = await Promise.all([
      fs.readFile(stagedCertPath, "utf8"),
      fs.readFile(stagedKeyPath, "utf8"),
    ]);
    tls.createSecureContext({ cert, key, minVersion: "TLSv1.3" });
    const degradationReasons = new Set<GatewayTlsDegradationReason>();
    if (
      certDirectory.parentSync.status === "unsupported" ||
      keyDirectory.parentSync.status === "unsupported"
    ) {
      degradationReasons.add("directory durability unavailable");
    }
    const certDegradationReasons = await publishGeneratedTlsOutput(
      stagedCertPath,
      path.join(certDirectory.path, path.basename(params.certPath)),
    );
    certDegradationReasons.forEach((reason) => degradationReasons.add(reason));
    // Preserve the published certificate on key failure: conditional pathname removal is not atomic.
    const keyDegradationReasons = await publishGeneratedTlsOutput(
      stagedKeyPath,
      path.join(keyDirectory.path, path.basename(params.keyPath)),
    );
    keyDegradationReasons.forEach((reason) => degradationReasons.add(reason));
    for (const reason of degradationReasons) {
      const degradation = {
        event: "gateway.tls.degraded",
        ownerKind: "gateway",
        ownerId: "tls",
        reason,
        state: "best-effort",
      };
      params.log?.warn?.(
        `[GATEWAY_TLS_DEGRADED] best-effort gateway:tls: ${degradation.reason}.`,
        degradation,
      );
    }
    params.log?.info?.(
      `gateway tls: generated self-signed cert at ${shortenHomeInString(params.certPath)}`,
    );
  } finally {
    await Promise.allSettled(
      [certStageDir, keyStageDir]
        .filter((dir): dir is string => Boolean(dir))
        .map((dir) => fs.rm(dir, { force: true, recursive: true })),
    );
  }
}

function resolveGatewayTlsCertPath(certPath: string | undefined): string {
  // Blank paths use the default; resolveUserPath owns trimming and home expansion.
  return resolveUserPath(
    typeof certPath === "string" && certPath.trim()
      ? certPath
      : path.join(CONFIG_DIR, "gateway", "tls", "gateway-cert.pem"),
  );
}

/** Read only public certificate bytes. Inspection never provisions or requires server secrets. */
export async function inspectGatewayTlsCertificate(
  cfg: Pick<GatewayTlsConfig, "enabled" | "certPath"> | undefined,
): Promise<Result<{ cert: string; fingerprintSha256: string }, string>> {
  if (cfg?.enabled !== true) {
    return err("gateway tls is disabled");
  }
  try {
    const cert = await readTlsLeafFile(resolveGatewayTlsCertPath(cfg.certPath));
    const fingerprintSha256 = normalizeTlsFingerprint(new X509Certificate(cert).fingerprint256);
    return fingerprintSha256
      ? ok({ cert, fingerprintSha256 })
      : err("gateway tls: unable to compute certificate fingerprint");
  } catch (error) {
    return err(`gateway tls: failed to load cert (${String(error)})`);
  }
}

/** Server lifecycle only: load TLS material; startup may also provision a missing pair. */
export async function loadGatewayTlsServerRuntime(
  cfg: GatewayTlsConfig | undefined,
  log?: GatewayTlsLog,
): Promise<
  GatewayTlsRuntime &
    (
      | { enabled: false }
      | { enabled: true; validFrom: Date; validTo: Date; extendedKeyUsage?: string[] }
    )
> {
  if (!cfg || cfg.enabled !== true) {
    return { enabled: false };
  }

  const autoGenerate = cfg.autoGenerate !== false;
  const baseDir = path.join(CONFIG_DIR, "gateway", "tls");
  // Only blank/whitespace values fall back to the default. Any non-empty path is
  // passed through verbatim so resolveUserPath owns all normalization (it trims
  // and expands ~); trimming here would duplicate it and silently rewrite paths
  // that contain leading/trailing spaces.
  const certPath = resolveGatewayTlsCertPath(cfg.certPath);
  const keyPath = resolveUserPath(
    typeof cfg.keyPath === "string" && cfg.keyPath.trim()
      ? cfg.keyPath
      : path.join(baseDir, "gateway-key.pem"),
  );
  const caPath = cfg.caPath ? resolveUserPath(cfg.caPath) : undefined;
  const runtime = { enabled: false, certPath, keyPath } as const;

  const hasCert = await pathExists(certPath);
  const hasKey = await pathExists(keyPath);

  if (!hasCert && !hasKey && autoGenerate) {
    try {
      await generateSelfSignedCert({ certPath, keyPath, log });
    } catch (error) {
      return {
        ...runtime,
        error: `gateway tls: failed to generate cert (${String(error)})`,
      };
    }
  }

  if (!(await pathExists(certPath)) || !(await pathExists(keyPath))) {
    return {
      ...runtime,
      error: "gateway tls: cert/key missing",
    };
  }

  try {
    const cert = await readTlsLeafFile(certPath);
    const key = await readTlsLeafFile(keyPath);
    const ca = caPath ? await fs.readFile(caPath, "utf8") : undefined;
    if (ca !== undefined) {
      // OpenSSL silently skips malformed CA material, including a truncated final PEM.
      const certificates = splitCertificateBundle(ca);
      if (certificates.length === 0) {
        throw new Error("CA bundle contains no certificates");
      }
      for (const pem of certificates) {
        void new X509Certificate(pem);
      }
    }
    const [leaf, ...issuers] = splitCertificateBundle(cert);
    if (!leaf) {
      throw new Error("server certificate bundle contains no certificates");
    }
    const x509 = new X509Certificate(leaf);
    let validFromMs = x509.validFromDate.getTime();
    let validToMs = x509.validToDate.getTime();
    let extendedKeyUsage = x509.keyUsage;
    let child = x509;
    for (const pem of issuers) {
      const issuer = new X509Certificate(pem);
      if (!issuer.ca || !child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
        throw new Error("server certificate chain: next certificate is not the issuing CA");
      }
      validFromMs = Math.max(validFromMs, issuer.validFromDate.getTime());
      validToMs = Math.min(validToMs, issuer.validToDate.getTime());
      extendedKeyUsage = intersectExtendedKeyUsage(extendedKeyUsage, issuer.keyUsage);
      child = issuer;
    }
    const fingerprintSha256 = normalizeTlsFingerprint(x509.fingerprint256 ?? "");

    if (!fingerprintSha256) {
      return {
        ...runtime,
        caPath,
        error: "gateway tls: unable to compute certificate fingerprint",
      };
    }

    const tlsOptions: tls.TlsOptions = { cert, key, ca, minVersion: "TLSv1.3" };
    // Reject incomplete renewals before any listener can adopt mismatched material.
    tls.createSecureContext(tlsOptions);
    return {
      ...runtime,
      enabled: true,
      caPath,
      fingerprintSha256,
      extendedKeyUsage,
      validFrom: new Date(validFromMs),
      validTo: new Date(validToMs),
      tlsOptions,
    };
  } catch (error) {
    return {
      ...runtime,
      caPath,
      error: `gateway tls: failed to load cert (${String(error)})`,
    };
  }
}
