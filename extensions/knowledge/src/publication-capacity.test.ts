import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { KnowledgeStorage } from "./storage.js";
import { createVault, plainAccess, useTestTempDirs } from "./test-support.js";

vi.mock("./scan-primitives.js", async (original) => ({
  ...(await original<typeof import("./scan-primitives.js")>()),
  MAX_ENTRIES: 4,
}));

const tempDirs = useTestTempDirs();

it("admits only claims that fit alongside their evidence and publication directories", async () => {
  const { config } = await createVault(tempDirs.make("knowledge-capacity-"));
  const writer = new KnowledgeStorage(config);
  const access = plainAccess();
  const original = await writer.attach(
    {
      requestId: randomUUID(),
      filename: "note.txt",
      attribution: "Field notes",
      offset: 0,
      data: Buffer.from("Alder").toString("base64"),
      final: true,
    },
    access,
  );
  const fingerprint = await writer.run(
    access,
    async (vault) => (await vault.scan()).ontology!.fingerprint,
  );
  const inputs = ["one", "two"].map((title) => ({
    requestId: randomUUID(),
    expectedOntologyFingerprint: fingerprint,
    title,
    body: "Alder",
    evidence: [original.evidence!],
    attribution: "Field notes",
    assertion_origin: "source" as const,
    claim_kind: "fact" as const,
  }));
  const body = "x".repeat(48_000);
  const large = Array.from({ length: 720 }, () => ({
    ...inputs[0]!,
    requestId: randomUUID(),
    body,
  }));
  await expect(writer.createClaims(large, access, "agent")).rejects.toThrow(/exceed 32 MiB/);
  await expect(writer.createClaims(inputs, access, "agent")).rejects.toThrow(/exceeds 4 entries/);
  expect(writer.mutation(access, inputs[0]!.requestId).receipt).toBeNull();
  await writer.createClaims(inputs.slice(0, 1), access, "agent");
  expect(await writer.run(access, async (vault) => (await vault.scan()).records.length)).toBe(1);
});
