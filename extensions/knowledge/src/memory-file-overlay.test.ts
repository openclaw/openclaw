import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { SqliteIdentityStore } from "./identity-store.js";
import { hideSupersededLines } from "./memory-file-overlay.js";
import { createKnowledgeService } from "./service.js";
import { KnowledgeStorage } from "./storage.js";
import { seedStructuredWriteFixture } from "./structured-write.test-support.js";
import { accessFor, apiFor, createVault, toolContext, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

it("hides a MEMORY.md line while its claim is superseded and shows it again after undo", async () => {
  const base = tempDirs.make("knowledge-overlay-");
  const { config } = await createVault(base);
  const api = apiFor(base, config);
  const owner = toolContext(api);
  const f: any = {
    api,
    owner,
    store: new SqliteIdentityStore(config.statePath),
    service: createKnowledgeService(api),
  };
  await seedStructuredWriteFixture(f);
  const old = await f.service.create_claim(
    f.claim({ title: "Soprano", body: "Theresa Bronn has performed as a soprano soloist." }),
    owner,
  );
  const fresh = await f.service.create_claim(
    f.claim({ title: "Bass", body: "Theresa Bronn has performed as a bass soloist." }),
    owner,
  );
  const fence = async (id: string) => {
    const { record } = await f.service.record_detail({ id }, owner);
    return { id, expectedRevision: record.revision, expectedHash: record.hash };
  };
  const supersede = async (undo: boolean) =>
    f.service.supersede(
      {
        requestId: randomUUID(),
        reason: "The user said she sings bass.",
        by: await fence(fresh.id),
        superseded: [await fence(old.id)],
        ...(undo ? { undo } : {}),
      },
      owner,
    );
  const memory =
    "# Memory\n- Theresa Bronn has performed as a soprano soloist.\n- She lives in Detroit.";
  const shown = async () =>
    hideSupersededLines(
      memory,
      (await new KnowledgeStorage(config, f.store).supersededClaimTexts(accessFor(owner, true)))
        .texts,
    );

  expect(await shown()).toBe(memory);
  await supersede(false);
  expect(await shown()).toBe("# Memory\n- She lives in Detroit.");
  await supersede(true);
  expect(await shown()).toBe(memory);
});
