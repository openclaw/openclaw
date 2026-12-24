import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { recoverDevice } from "../recovery-api.js";
import { interruptedEdit } from "./interrupted-edit.test-support.js";
import { PublicationFiles } from "./publication-files.js";
import { digest } from "./scan-primitives.js";
import { createKnowledgeService } from "./service.js";
import { KnowledgeStorage } from "./storage.js";
import { draft } from "./structured-write.test-support.js";
import { accessFor, hostApi, plainAccess, toolContext, useTestTempDirs } from "./test-support.js";

const temp = useTestTempDirs();
const tempState = () => realpathSync(temp.make("knowledge-recovery-"));

function gardenClaim() {
  const text = "The garden club meets on Tuesday.";
  return {
    requestId: randomUUID(),
    attribution: "Owner",
    excerpt: text,
    items: [{ kind: "fact" as const, text }],
  };
}

async function interruptedClaimEdit() {
  const f = await interruptedEdit({ claim: gardenClaim(), stateDir: tempState() });
  const read = (storage = f.writer) =>
    storage.run(f.access, async (vault) => (await vault.scan()).records);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", f.root, ...args], { encoding: "utf8" }).trimEnd();
  const durable = () => ({
    head: git("rev-parse", "HEAD"),
    rows: f.state.withDatabase((db) =>
      Object.fromEntries(
        [
          "mutations",
          "history",
          "observations",
          "git_files",
          "git_jobs",
          "keyword_withdrawals_v1",
          "lifecycle_guards_v1",
        ].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
      ),
    ),
  });
  const claim = (await read()).find((record) => record.kind === "claim")!;
  const withdrawn = claim.raw.replace(/^lifecycle: active$/m, "lifecycle: withdrawn");
  expect(withdrawn).not.toBe(claim.raw);
  const claimFile = path.join(f.root, "private", claim.path);
  return { ...f, read, git, durable, claim, withdrawn, claimFile };
}

function recoveryCommand(stateDir: string, review: Parameters<typeof recoverDevice>[0]) {
  return (...extra: string[]) =>
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/knowledge-recover-device.ts",
        ...Object.entries(review).flatMap(([key, value]) => [`--${key}`, value]),
        ...extra,
      ],
      {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        env: {
          ...process.env,
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
        },
        encoding: "utf8",
        stdio: "pipe",
      },
    );
}

async function interruptedConversationEdit(sessionId: string) {
  const services: Array<{ stop: () => unknown }> = [];
  const { api, stateDir } = hostApi(realpathSync(temp.make("knowledge-recovery-")), {
    policy: { writesEnabled: true },
    extra: { registerService: (service: { stop: () => unknown }) => services.push(service) },
  });
  const context = toolContext(api, "main", {
    kind: "conversation",
    agentId: "main",
    sessionId,
    sessionKey: "agent:main:group:test",
  });
  const service = createKnowledgeService(api);
  try {
    const query = { query: "Publication test" };
    await service.lookup(query, context);
    const status = await service.status({}, context);
    expect(status.scope).toBe(`conversation:${sessionId}`);
    const f = await interruptedEdit({ stateDir, access: accessFor(context, true) });
    expect(status.vault).toBe(f.review.vault);
    await expect(service.status({}, context)).resolves.toMatchObject({ vault: f.review.vault });
    await expect(service.lookup(query, context)).resolves.toMatchObject({ total: 1 });
    return { ...f, scope: status.scope };
  } finally {
    for (const registered of services) {
      await registered.stop();
    }
  }
}

it.each(["UUID", "hex"])("recovers the conversation scope from status (%s)", async (format) => {
  const sessionId = format === "UUID" ? randomUUID() : "a".repeat(36);
  const { owner, review, scope, settings, access } = await interruptedConversationEdit(sessionId);
  const preview = recoverDevice(review, owner);
  const run = recoveryCommand(owner.stateDir, { ...review, scope });
  expect(JSON.parse(run())).toEqual(preview);
  const apply = { ...review, scope, apply: preview.hash };
  expect(() => recoverDevice({ ...apply, scope: "conversation:" + randomUUID() }, owner)).toThrow(
    /expected one matching accepted write/,
  );
  expect(() => recoverDevice({ ...apply, scope: scope + ":extra" }, owner)).toThrow(
    /invalid --scope.*knowledge_status.*before the interruption/,
  );
  expect(() => recoverDevice({ ...apply, vault: "a".repeat(36) }, owner)).toThrow(
    "invalid vault ID",
  );
  expect(recoverDevice(apply, owner)).toEqual({ ...preview, applied: true });
  const reopened = new KnowledgeStorage(settings);
  expect(reopened.mutation(access, review.request, { includeFiles: false }).receipt?.state).toBe(
    "accepted",
  );
  expect(reopened.resume(access, review.request)).toMatchObject({
    state: "published",
    revision: 2,
  });
  expect((await reopened.lookup({ query: "Publication test" }, access)).total).toBe(1);
});

it("keeps the update pending until the authorized publisher resumes the original request", async () => {
  const { owner, review, root, access, file, writer, settings } = await interruptedEdit({
    stateDir: tempState(),
  });
  const original = readFileSync(file);
  const manifest = readFileSync(path.join(root, "vault.json"));
  const run = recoveryCommand(owner.stateDir, review);
  const preview = JSON.parse(run());
  expect(preview).toEqual({ applied: false, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(() => writer.resume(access, review.request)).toThrow("Stale publisher root identity");
  expect(() => run("--apply", "0".repeat(64))).toThrow(/reviewed plan/);
  const apply = { ...review, apply: preview.hash };
  expect(JSON.parse(run("--apply", preview.hash))).toEqual({ ...preview, applied: true });
  expect(() => recoverDevice(apply, owner)).toThrow(/device number/);
  expect(readFileSync(file)).toEqual(original);
  expect(readFileSync(path.join(root, "vault.json"))).toEqual(manifest);
  const reopened = new KnowledgeStorage(settings);
  expect(() => reopened.assertReadable()).toThrow(/pending or conflicted/);
  expect(reopened.resume(access, review.request)).toMatchObject({
    state: "published",
    revision: 2,
  });
  expect(reopened.resume(access, review.request).revision).toBe(2);
  await expect(reopened.lookup({ query: "Publication test" }, access)).resolves.toMatchObject({
    total: 1,
    outcome: "found",
  });
  expect(readFileSync(file, "utf8")).toContain("Revised after review.");
});

it("reads the published record while an untouched edit waits, but never a partly installed one", async () => {
  const { review, access, file, writer } = await interruptedEdit({ stateDir: tempState() });
  const read = () => writer.run(access, async (vault) => (await vault.scan()).records);
  const published = readFileSync(file, "utf8");
  const [record] = await read();
  expect(record).toMatchObject({ revision: 1, writtenByAgentId: "main" });
  expect(record!.raw).toBe(published);
  expect(() => writer.assertReadable()).toThrow(/vault root identity changed/);
  await expect(writer.save(draft(), access, "agent")).rejects.toThrow(
    /vault root identity changed/,
  );
  expect(() => writer.resume(access, review.request)).toThrow("Stale publisher root identity");

  const installed = published + "Partly installed.\n";
  await expect(
    writer.run(access, async (vault) => {
      writeFileSync(file, installed);
      return vault.scan();
    }),
  ).rejects.toThrow(/vault root identity changed/);
  for (const changed of [installed, "\uFEFF" + published]) {
    writeFileSync(file, changed);
    await expect(read()).rejects.toThrow(/vault root identity changed/);
  }
  writeFileSync(file, published);
  expect(await read()).toHaveLength(1);
});

it("keeps answering after restarts and touched timestamps while an untouched edit waits", async () => {
  const f = await interruptedClaimEdit();
  const before = f.durable();
  for (const seconds of [1, 2]) {
    utimesSync(f.file, seconds, seconds);
    utimesSync(f.claimFile, seconds, seconds);
    const restarted = new KnowledgeStorage(f.settings);
    for (const query of ["Publication test", f.claim.id]) {
      expect((await restarted.lookup({ query }, f.access)).total).toBe(1);
      expect((await restarted.lookup({ query }, f.access)).total).toBe(1);
    }
  }
  expect(f.durable()).toEqual(before);
});

it("leaves nothing behind when other files differ, then records them once the edit is recovered", async () => {
  const f = await interruptedClaimEdit();
  const before = f.durable();
  const added = path.join(path.dirname(f.file), "added.md");
  const withdraw = () => writeFileSync(f.claimFile, f.withdrawn);
  const blocked = async () => {
    for (const storage of [f.writer, f.writer, new KnowledgeStorage(f.settings)]) {
      await expect(f.read(storage)).rejects.toThrow(/vault root identity changed/);
      expect(f.durable()).toEqual(before);
    }
  };
  for (const change of [
    withdraw,
    () => rmSync(f.claimFile),
    () => writeFileSync(added, readFileSync(f.file)),
  ]) {
    change();
    await blocked();
    writeFileSync(f.claimFile, f.claim.raw);
    rmSync(added, { force: true });
    expect(await f.read()).toHaveLength(2);
  }

  withdraw();
  f.state.withDatabase((db) =>
    db.exec(
      "CREATE TRIGGER stop_halfway BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'stopped halfway'); END",
    ),
  );
  await expect(f.read()).rejects.toThrow("stopped halfway");
  expect(f.durable()).toEqual(before);
  f.state.withDatabase((db) => db.exec("DROP TRIGGER stop_halfway"));
  await blocked();

  const { hash } = recoverDevice(f.review, f.owner);
  recoverDevice({ ...f.review, apply: hash }, f.owner);
  expect(f.writer.resume(f.access, f.review.request).state).toBe("published");
  const claim = (await f.read()).find((record) => record.id === f.claim.id);
  expect(claim).toMatchObject({ lifecycle: "withdrawn", revision: 2 });
  const after = f.durable();
  expect(after.rows.keyword_withdrawals_v1).toHaveLength(1);
  expect(after.head).not.toBe(before.head);
  expect(f.git("show", `HEAD:private/${f.claim.path}`)).toBe(f.withdrawn.trimEnd());
});

it("stays blocked when a cited source changed or writes are off while an untouched edit waits", async () => {
  const { access, root, settings, writer } = await interruptedEdit({
    citation: "tracked",
    stateDir: tempState(),
  });
  const query = { query: "Publication test" };
  expect((await writer.lookup(query, access)).total).toBe(1);
  const readOnly = new KnowledgeStorage({ ...settings, writesEnabled: false });
  await expect(readOnly.lookup(query, access)).rejects.toThrow(/vault root identity changed/);
  const source = path.join(root, "private", "artifacts/source.txt");
  writeFileSync(source, "Changed!");
  await expect(writer.lookup(query, access)).rejects.toThrow(/vault root identity changed/);
  writeFileSync(source, "Original");
  expect((await writer.lookup(query, access)).total).toBe(1);
});

it("keeps answering past other pages that were already invalid before the waiting edit", async () => {
  const access = plainAccess();
  const { settings } = await interruptedEdit({
    access,
    beforeEdit: async (writer, files) => {
      const save = (title: string, dependencies: string[] = []) =>
        writer.save({ ...draft(), requestId: randomUUID(), title, dependencies }, access, "agent");
      const scan = () => writer.run(access, async (vault) => (await vault.scan()).records);
      const copied = await save("Copied page");
      const removed = await save("Removed page");
      const dependent = await save("Dependent page", [removed.id!]);
      expect((await scan()).every((record) => record.valid)).toBe(true);
      const file = path.join(files, copied.path!);
      copyFileSync(file, path.join(path.dirname(file), "copy.md"));
      rmSync(path.join(files, removed.path!));
      const invalid = (await scan()).filter((record) => !record.valid).map((record) => record.id);
      expect(invalid.toSorted()).toEqual([copied.id, copied.id, dependent.id].toSorted());
    },
    stateDir: tempState(),
  });
  const restarted = new KnowledgeStorage(settings);
  expect((await restarted.lookup({ query: "Publication test" }, access)).total).toBe(1);
  expect((await restarted.lookup({ query: "Publication test" }, access)).total).toBe(1);
});

it("doesn't run waiting Git checkpoints while an untouched edit waits", async () => {
  const f = await interruptedClaimEdit();
  f.state.withDatabase((db) => db.exec("UPDATE git_jobs SET state='pending'"));
  const before = f.durable();
  expect(await f.read()).toHaveLength(2);
  expect(f.durable()).toEqual(before);
});

it("refuses new write work while an untouched edit waits, but still replays finished requests", async () => {
  const claim = gardenClaim();
  const { access, state, writer } = await interruptedEdit({ claim, stateDir: tempState() });
  const journal = () =>
    state.withDatabase((db) => db.prepare("SELECT request,state FROM mutations").all());
  const before = journal();
  const blocked = /vault root identity changed/;
  await expect(
    writer.remember({ ...claim, requestId: randomUUID() }, access, "agent"),
  ).rejects.toThrow(blocked);
  await expect(writer.planConversations({ sources: [] }, access)).rejects.toThrow(blocked);
  await expect(writer.relink({}, access, "agent")).rejects.toThrow(blocked);
  await expect(writer.relink({ dryRun: true }, access, "agent")).resolves.toMatchObject({
    dryRun: true,
  });
  expect((await writer.remember(claim, access, "agent")).items).toHaveLength(1);
  expect(journal()).toEqual(before);
});

it.each(["copy", "edit", "bom", "stage", "backup", "link", "scope", "vault", "request"])(
  "leaves the original receipt locked when review detects a changed %s",
  async (kind) => {
    const { owner, review, root, access, file, writer } = await interruptedEdit({
      stateDir: tempState(),
    });
    const { hash } = recoverDevice(review, owner);
    const originalRequest = review.request;
    if (kind === "copy") {
      renameSync(root, root + ".saved");
      cpSync(root + ".saved", root, { recursive: true });
      review.to = new PublicationFiles(root).identity();
    } else if (kind === "edit") {
      writeFileSync(file, "unpublished external edit");
    } else if (kind === "bom") {
      writeFileSync(file, Buffer.concat([Buffer.from("\uFEFF"), readFileSync(file)]));
    } else if (kind === "link") {
      renameSync(file, file + ".original");
      symlinkSync(file + ".original", file);
    } else if (kind === "stage" || kind === "backup") {
      const history = path.join(root, "private", ".knowledge-history", review.request);
      mkdirSync(history, { recursive: true });
      writeFileSync(path.join(history, kind === "stage" ? "0.stage" : "1.before"), "retained");
    } else if (kind === "scope" || kind === "vault" || kind === "request") {
      review[kind] = randomUUID();
    }
    const content = readFileSync(file);
    expect(() => recoverDevice({ ...review, apply: hash }, owner)).toThrow(
      /refused|Unsafe publication/,
    );
    expect(readFileSync(file)).toEqual(content);
    expect(() => writer.resume(access, originalRequest)).toThrow("Stale publisher root identity");
    expect(() => writer.assertReadable()).toThrow(/root identity changed/);
  },
);

it("previews earlier journals without adding the claim table", async () => {
  const { owner, review, state } = await interruptedEdit({ stateDir: tempState() });
  state.withDatabase((db) => db.exec("DROP TABLE claim_publications_v1"));
  expect(recoverDevice(review, owner).applied).toBe(false);
  expect(
    state.withDatabase((db) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='claim_publications_v1'").get(),
    ),
  ).toBeUndefined();
});

it.each(["tracked", "pending"] as const)(
  "preserves the accepted update when a %s citation changes",
  async (citation) => {
    const { owner, review, root, writer } = await interruptedEdit({
      citation,
      stateDir: tempState(),
    });
    const { hash } = recoverDevice(review, owner);
    writeFileSync(path.join(root, "private", "artifacts/source.txt"), "Changed");
    expect(() => recoverDevice({ ...review, apply: hash }, owner)).toThrow(/Evidence hash/);
    expect(() => writer.assertReadable()).toThrow(/root identity changed/);
  },
);

it.each(["checkpoint", "extra", "batch", "registry"])(
  "refuses a reviewed plan after a %s change",
  async (kind) => {
    const { owner, review, state } = await interruptedEdit({ stateDir: tempState() });
    const { hash } = recoverDevice(review, owner);
    if (kind === "registry") {
      const registry = path.join(owner.stateDir, "knowledge", "registry.sqlite");
      renameSync(registry, registry + ".saved");
    } else {
      state.withDatabase((db) => {
        if (kind === "checkpoint") {
          db.exec("UPDATE identities SET manifest = json_set(manifest, '$.generation', 0)");
        } else if (kind === "extra") {
          db.exec("UPDATE mutations SET state = 'conflict' WHERE state = 'published'");
        } else {
          db.prepare("INSERT INTO claim_publications_v1 VALUES (?, ?, ?, 0, NULL)").run(
            review.scope,
            review.request,
            review.request,
          );
        }
      });
    }
    expect(() => recoverDevice({ ...review, apply: hash }, owner)).toThrow(
      /recovery refused|registry is missing/,
    );
    const unchanged = state.withDatabase((db) =>
      db.prepare("SELECT plan FROM mutations WHERE request = ?").get(review.request),
    );
    expect(digest(String(unchanged?.plan))).toBe(hash);
  },
);
