import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import type { createNextcloudTalkWebhookSpool } from "./webhook-spool.js";

type IngressFixture = {
  stateDir: string;
  spools: ReturnType<typeof createNextcloudTalkWebhookSpool>[];
};

export async function cleanupIngressFixture({ stateDir, spools }: IngressFixture) {
  const stopped = await Promise.allSettled(
    spools.splice(0).map(async (spool) => {
      await spool.stop();
    }),
  );
  const errors: unknown[] = stopped.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  try {
    await sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync(
      path.join(stateDir, "state", "openclaw.sqlite"),
    );
    await fs.rm(stateDir, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
  return errors;
}

export function throwFixtureErrors(errors: unknown[]) {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Nextcloud ingress fixture cleanup failed");
  }
}

export async function withIngressFixture(
  prefix: string,
  run: (fixture: IngressFixture) => Promise<void>,
) {
  const fixture: IngressFixture = {
    stateDir: await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
    spools: [],
  };
  const errors: unknown[] = [];
  try {
    await run(fixture);
  } catch (error) {
    errors.push(error);
  }
  errors.push(...(await cleanupIngressFixture(fixture)));
  throwFixtureErrors(errors);
}
