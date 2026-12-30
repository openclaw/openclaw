import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  racePromiseWithAbortSignal,
  raceWithTimeout,
  resolveTimeoutMs,
} from "openclaw/plugin-sdk/time-runtime";
import { fetchHealthUrl } from "../../../docker-runtime.js";

const MATRIX_QA_DEFAULT_IMAGE =
  "ghcr.io/matrix-construct/tuwunel:v1.9.3@sha256:678b7f5350e06a41614444497c587da9dddf66767e4068a27480402f3c1367d0";
const MATRIX_QA_DEFAULT_SERVER_NAME = "matrix-qa.test";
export const MATRIX_QA_INTERNAL_PORT = 8008;
export const MATRIX_QA_SERVICE = "matrix-qa-homeserver";
function resolveHealthRequestTimeoutMs() {
  return resolveTimeoutMs("plugin.qa-lab.matrix.homeserver.health-request", 2_000);
}

function buildVersionsUrl(baseUrl: string) {
  return `${baseUrl}_matrix/client/versions`;
}

export async function isMatrixVersionsReachable(
  baseUrl: string,
  timeoutSignal = AbortSignal.timeout(resolveHealthRequestTimeoutMs()),
  signal?: AbortSignal,
) {
  try {
    const probeSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await racePromiseWithAbortSignal(
      () => fetchHealthUrl(buildVersionsUrl(baseUrl), { signal: probeSignal }),
      probeSignal,
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function withMatrixQaHarnessTimeout<T>(
  label: string,
  timeoutMs: number,
  task: Promise<T>,
): Promise<T> {
  return await raceWithTimeout(task, timeoutMs, () => {
    throw new Error(`${label} timed out after ${timeoutMs}ms`);
  });
}

export async function waitForReachableMatrixBaseUrl(params: {
  composeFile: string;
  containerBaseUrl: string | null;
  hostBaseUrl: string;
}) {
  const timeoutMs = resolveTimeoutMs("plugin.qa-lab.matrix.homeserver.reachable", 60_000);
  const healthRequestMs = resolveHealthRequestTimeoutMs();
  const deadline = performance.now() + timeoutMs;
  const candidateBaseUrls = params.containerBaseUrl
    ? [params.hostBaseUrl, params.containerBaseUrl]
    : [params.hostBaseUrl];

  while (true) {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      break;
    }
    const probeController = new AbortController();
    let reachableCandidate: string | undefined;
    const requestTimeoutMs = Math.min(healthRequestMs, Math.floor(remainingMs));
    try {
      reachableCandidate = await Promise.any(
        candidateBaseUrls.map(async (baseUrl) => {
          if (
            await isMatrixVersionsReachable(
              baseUrl,
              AbortSignal.timeout(Math.max(1, requestTimeoutMs)),
              probeController.signal,
            )
          ) {
            return baseUrl;
          }
          throw new Error("Matrix versions endpoint unreachable");
        }),
      );
    } catch {
    } finally {
      probeController.abort();
    }
    const remainingSleepMs = deadline - performance.now();
    if (remainingSleepMs <= 0) {
      break;
    }
    if (reachableCandidate) {
      return reachableCandidate;
    }
    await sleep(Math.min(1_000, remainingSleepMs));
  }

  const candidateLabel = params.containerBaseUrl
    ? `${params.hostBaseUrl} or ${params.containerBaseUrl}`
    : params.hostBaseUrl;
  throw new Error(
    [
      `Matrix homeserver did not become healthy within ${timeoutMs / 1000}s.`,
      `Last checked: ${candidateLabel}`,
      `Hint: check container logs with \`docker compose -f ${params.composeFile} logs ${MATRIX_QA_SERVICE}\`.`,
    ].join("\n"),
  );
}

export async function writeMatrixQaHarnessFiles(params: { outputDir: string }) {
  const image = process.env.OPENCLAW_QA_MATRIX_TUWUNEL_IMAGE?.trim() || MATRIX_QA_DEFAULT_IMAGE;
  const registrationToken = `matrix-qa-${randomUUID()}`;
  const serverName = MATRIX_QA_DEFAULT_SERVER_NAME;
  const composeFile = path.join(params.outputDir, "docker-compose.matrix-qa.yml");
  const dataDir = path.join(params.outputDir, "data");

  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(
    composeFile,
    `services:
  ${MATRIX_QA_SERVICE}:
    image: ${image}
    ports:
      - target: ${MATRIX_QA_INTERNAL_PORT}
        host_ip: 127.0.0.1
    environment:
      TUWUNEL_ADDRESS: "0.0.0.0"
      TUWUNEL_ALLOW_ENCRYPTION: "true"
      TUWUNEL_ALLOW_FEDERATION: "false"
      TUWUNEL_ALLOW_REGISTRATION: "true"
      TUWUNEL_DATABASE_PATH: "/var/lib/tuwunel"
      TUWUNEL_PORT: "${MATRIX_QA_INTERNAL_PORT}"
      TUWUNEL_REGISTRATION_TOKEN: "${registrationToken}"
      TUWUNEL_SERVER_NAME: "${serverName}"
    volumes:
      - ./data:/var/lib/tuwunel
\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    outputDir: params.outputDir,
    composeFile,
    image,
    serverName,
    registrationToken,
  };
}
