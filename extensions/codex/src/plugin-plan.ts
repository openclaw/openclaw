import { createHash } from "node:crypto";
import { readRegularFile } from "openclaw/plugin-sdk/file-access-runtime";
import { z } from "zod";
import { parseCodexPluginMarketplaceId } from "./plugin-marketplace-discovery.js";

const maxBytes = 1024 * 1024;
const id = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const release = z.strictObject({
  version: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const target = z.strictObject({ host: id, account: id });
const inventory = z.strictObject({
  plugin: z
    .string()
    .max(256)
    .refine((value) => Boolean(parseCodexPluginMarketplaceId(value))),
  agent: id,
  release,
  targets: z
    .array(
      z.discriminatedUnion("offline", [
        target.extend({ offline: z.literal(true) }),
        target.extend({
          offline: z.undefined().optional(),
          offered: release.nullable(),
          installed: release.nullable(),
        }),
      ]),
    )
    .min(1)
    .max(1000),
});

export async function reviewCodexPluginPlan(path: string, expected?: string) {
  const { buffer } = await readRegularFile({ filePath: path, maxBytes });
  if (expected !== undefined && !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error("Expected a 64-character lowercase SHA-256 digest for --expect-plan.");
  }
  let input: unknown;
  try {
    input = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("Invalid JSON in Codex plugin inventory.");
  }
  const parsed = inventory.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "root";
    throw new Error(`Invalid Codex plugin inventory at ${field}.`);
  }
  const data = parsed.data;
  const matches = (candidate: z.infer<typeof release> | null) =>
    candidate?.sha256 === data.release.sha256 && candidate.version === data.release.version;
  const seen = new Set<string>();
  const targets = data.targets.map((entry) => {
    const key = `${entry.host}/${entry.account}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate target in Codex plugin inventory: ${key}`);
    }
    seen.add(key);
    if ("offline" in entry) {
      return { ...entry, action: "offline" };
    }
    if (!matches(entry.offered)) {
      return { ...entry, action: "source-mismatch" };
    }
    const action = !entry.installed ? "install" : matches(entry.installed) ? "current" : "update";
    return { ...entry, action };
  });
  targets.sort((a, b) => {
    const left = `${a.host}/${a.account}`;
    const right = `${b.host}/${b.account}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const plan = { ...data, targets };
  const planSha256 = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
  if (expected !== undefined && expected !== planSha256) {
    throw new Error("Codex plugin plan changed. Review the current inventory before proceeding.");
  }
  return { ...plan, planSha256 };
}
