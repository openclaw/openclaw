import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { scanGatewayLogSentinels } from "./gateway-log-sentinel.js";
import type { DifferentialStep } from "./release-differential.js";

const outcome = z.object({
  servingExpectedBuild: z.boolean(),
  status: z.string().nullable(),
  reportedStatus: z.string().nullable(),
  rollback: z.string().nullable(),
  productFailure: z.boolean(),
  errorSignatures: z.array(z.string()),
  stores: z
    .array(
      z.object({
        role: z.enum(["shared", "agent"]),
        agentId: z.string().nullable(),
        version: z.number().int().positive(),
        minReader: z.number().int().positive(),
      }),
    )
    .nonempty(),
});
const settlement = z.object({
  status: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  processTreeState: z.literal("terminated"),
  signal: z.null(),
  receivedSignal: z.null(),
  error: z.undefined().optional(),
});

export async function runUpdateLane({
  repoRoot,
  tarball,
  outputDir,
  driverVersion,
  env,
}: {
  repoRoot: string;
  tarball: string;
  outputDir: string;
  driverVersion: string;
  env: NodeJS.ProcessEnv;
}): Promise<DifferentialStep[]> {
  const artifacts = path.join(outputDir, "published-driver");
  await fs.mkdir(artifacts);
  const log = await fs.open(path.join(outputDir, "published-driver.log"), "wx", 0o600);
  let code: number;
  try {
    const child = spawn(
      "bash",
      [
        "scripts/e2e/published-driver-update-docker.sh",
        tarball,
        artifacts,
        driverVersion,
        "differential",
      ],
      {
        cwd: repoRoot,
        env: { ...env, DOCKER_E2E_HARNESS_ROOT_DIR: repoRoot },
        stdio: ["ignore", log.fd, log.fd],
      },
    );
    await once(child, "close");
    if (child.exitCode === null) {
      throw new Error("Published-driver process was interrupted before returning an exit code");
    }
    code = child.exitCode;
  } finally {
    await log.close();
  }
  const read = (name: string) => fs.readFile(path.join(artifacts, name), "utf8");
  const readJson = async (name: string): Promise<unknown> => JSON.parse(await read(name));
  const raw = await readJson("differential.json").catch(async (cause: unknown) => {
    const phase = (await read("phase.txt").catch(() => "prepare-container")).trim();
    throw new Error(
      `Published-driver observation incomplete at ${phase} (exit ${code}); see ${artifacts}`,
      { cause },
    );
  });
  const readExit = async (name: string) => settlement.parse(await readJson(name + "-exit.json"));
  const update = await readExit("update");
  if (driverVersion === "2026.9.9") {
    const offline = z
      .object({
        mode: z.literal("no-restart"),
        reportedStatus: z.string(),
        reason: z.string().nullable(),
        doctorExit: z.number().int().nonnegative(),
        doctorDurationMs: z.number().nonnegative(),
        installedExpectedBuild: z.boolean(),
        integrity: z.string(),
        productFailure: z.boolean(),
        errorSignatures: z.array(z.string()),
      })
      .parse(raw);
    if (code !== (offline.productFailure ? update.status || 1 : 0)) {
      throw new Error(
        "Published-driver exit does not match its no-restart update receipt: " + code,
      );
    }
    return [
      {
        step: "update --no-restart",
        exitCode: update.status,
        durationMs: update.durationMs,
        observations: { reportedStatus: offline.reportedStatus, reason: offline.reason },
        errorSignatures: [],
      },
      {
        step: "update Doctor child",
        exitCode: offline.doctorExit,
        durationMs: offline.doctorDurationMs,
        observations: {},
        errorSignatures: offline.errorSignatures,
      },
      {
        step: "verify installed update",
        exitCode: code,
        durationMs: 0, // Fixture checks are not product latency.
        observations: {
          installedExpectedBuild: offline.installedExpectedBuild,
          integrity: offline.integrity,
        },
        errorSignatures: [],
      },
    ];
  }
  const fingerprint = outcome.parse(raw);
  const status = await readExit("recorded-run");
  const probe = await readExit("running-version");
  if (code !== (fingerprint.productFailure ? update.status || 1 : 0)) {
    throw new Error("Published-driver exit does not match its settled update receipt: " + code);
  }
  const observations: DifferentialStep["observations"] = {
    status: fingerprint.status,
    rollback: fingerprint.rollback,
  };
  for (const store of fingerprint.stores) {
    const key = store.role === "shared" ? "shared" : "agent:" + store.agentId;
    observations[key + ".schema"] = store.version;
    observations[key + ".readerFloor"] = store.minReader;
  }
  const logs = scanGatewayLogSentinels(await read("gateway.log"));
  return [
    {
      step: "update",
      exitCode: update.status,
      durationMs: update.durationMs,
      observations: { reportedStatus: fingerprint.reportedStatus },
      errorSignatures: fingerprint.errorSignatures,
    },
    {
      step: "update status",
      exitCode: status.status,
      durationMs: status.durationMs,
      observations,
      errorSignatures: [],
    },
    {
      step: "gateway probe after update",
      exitCode: probe.status,
      durationMs: probe.durationMs,
      observations: { servingExpectedBuild: fingerprint.servingExpectedBuild },
      errorSignatures: [...new Set(logs.map((entry) => entry.kind))],
    },
    {
      step: "verify published-driver update",
      exitCode: code,
      durationMs: 0, // Includes harness teardown, not a separately timed product step.
      observations: {},
      errorSignatures: [],
    },
  ];
}
