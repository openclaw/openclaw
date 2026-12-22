import fs from "node:fs/promises";
import { expect } from "vitest";
import { targetPlan } from "./apply-plan.test-support.js";
import { writeJsonFile, type ApplyFixture } from "./apply.test-support.js";
import type { SecretsApplyPlan } from "./plan.js";
export async function checkRetainedServiceAccount(
  fixture: ApplyFixture,
  direction: "object-to-json-text" | "json-text-to-object",
  apply: (plan: SecretsApplyPlan) => ReturnType<typeof import("./apply.js").runSecretsApply>,
) {
  const readText = (file: string) => fs.readFile(file, "utf8");
  const readJsonFile = async (file: string) =>
    JSON.parse(await readText(file)) as Record<string, unknown>;
  const writeConfig = (value: unknown) => writeJsonFile(fixture.configPath, value);
  const serviceAccount = {
    type: "service_account",
    client_email: "migration-proof@example.test",
    private_key: "synthetic-service-account-private-key",
  };
  const jsonText = JSON.stringify(serviceAccount);
  const originalValue = direction === "object-to-json-text" ? serviceAccount : jsonText;
  const retained = {
    client_email: serviceAccount.client_email,
    private_key: serviceAccount.private_key,
  };
  const copiedValue = direction === "object-to-json-text" ? JSON.stringify(retained) : retained;
  const configFor = (value: unknown) => ({
    channels: { googlechat: { enabled: false, serviceAccount: value } },
  });
  await writeConfig(configFor(originalValue));
  const backup = `${fixture.configPath}.bak.2`;
  await writeJsonFile(backup, configFor(copiedValue));
  const before = await readText(backup);
  const unrelatedBackup = `${fixture.configPath}.bak.3`;
  const otherKey = { ...serviceAccount, private_key: "synthetic-other-private-key" };
  await writeJsonFile(
    unrelatedBackup,
    configFor(direction === "object-to-json-text" ? JSON.stringify(otherKey) : otherKey),
  );
  const unrelatedBefore = await readText(unrelatedBackup);
  fixture.env.GOOGLECHAT_SERVICE_ACCOUNT = jsonText;
  const ref = {
    source: "env" as const,
    provider: "default",
    id: "GOOGLECHAT_SERVICE_ACCOUNT",
  };

  const result = await apply(
    targetPlan({
      type: "channels.googlechat.serviceAccount",
      path: "channels.googlechat.serviceAccount",
      ref,
    }),
  );

  expect(result.warnings.join(" ")).toContain("openclaw.json.bak.2");
  expect(result.warnings.join(" ")).not.toContain("openclaw.json.bak.3");
  expect(result.warnings.join(" ")).not.toContain(serviceAccount.private_key);
  expect(result.warnings.join(" ")).not.toContain(serviceAccount.client_email);
  expect(await readText(backup)).toBe(before);
  expect(await readText(unrelatedBackup)).toBe(unrelatedBefore);
  expect(await readJsonFile(fixture.configPath)).toHaveProperty(
    "channels.googlechat.serviceAccount",
    ref,
  );
}
