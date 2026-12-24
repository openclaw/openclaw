import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { recoverDevice } from "../recovery-api.js";
import type { VaultAccess } from "./access.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { PublicationFiles } from "./publication-files.js";
import { digest } from "./scan-primitives.js";
import { createKnowledgeService } from "./service.js";
import { scopeKey } from "./storage-types.js";
import { KnowledgeStorage } from "./storage.js";
import { StoreRegistry } from "./store-registry.js";
import { draft, edit } from "./structured-write.test-support.js";
import { accessFor, hostApi, plainAccess, toolContext, useTestTempDirs } from "./test-support.js";

const temp = useTestTempDirs();

function provision(stateDir: string) {
  const registry = new StoreRegistry(path.join(stateDir, "knowledge"));
  try {
    const { bindings, stores } = registry.provision("agent:main");
    return { ...stores[bindings["agent:main"]!]!, writesEnabled: true };
  } finally {
    registry.close();
  }
}

async function interruptedEdit({
  citation,
  stateDir = realpathSync(temp.make("knowledge-recovery-")),
  access = plainAccess(),
}: { citation?: "tracked" | "pending"; stateDir?: string; access?: VaultAccess } = {}) {
  const settings = provision(stateDir);
  const { root } = settings;
  const state = new SqliteIdentityStore(settings.statePath);
  const scope = scopeKey(access.scope);
  const writer = new KnowledgeStorage(settings, state);
  await writer.initialize(access);
  const input = draft();
  const source = "artifacts/source.txt";
  if (citation) {
    mkdirSync(path.join(root, scope, "artifacts"), { recursive: true });
    writeFileSync(path.join(root, scope, source), "Original");
  }
  const attachments = [{ path: source, sha256: digest("Original") }];
  const saved = await writer.save(citation ? { ...input, attachments } : input, access, "agent");
  if (citation === "pending") {
    // Keep the published descriptor while simulating a citation awaiting its Git checkpoint.
    const removed = state.withDatabase((db) =>
      db.prepare("DELETE FROM git_files WHERE scope=? AND path=?").run(scope, scope + "/" + source),
    );
    expect(Number(removed.changes)).toBe(1);
  }
  const update = edit({ ...input, ...saved }, { body: "Revised after review.\n" });
  const interrupted = new KnowledgeStorage(settings, state, (stage) => {
    if (stage === "after-accept") {
      throw new Error("interrupted");
    }
  });
  const to = new PublicationFiles(root).identity();
  const from = to.replace(":", "1:");
  {
    using identity = vi.spyOn(PublicationFiles.prototype, "identity").mockReturnValue(from);
    await expect(interrupted.save(update, access, "agent")).rejects.toThrow("interrupted");
    expect(identity).toHaveBeenCalled();
  }
  const request = update.requestId;
  const owner = { stateDir, assertCurrent: access.assertCurrent };
  const review = { vault: settings.vaultId, scope, request, from, to };
  const file = path.join(root, scope, saved.path!);
  return { owner, review, root, access, file, writer, settings, state };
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
    await expect(service.status({}, context)).rejects.toThrow(/vault root identity changed/);
    await expect(service.lookup(query, context)).rejects.toThrow(/vault root identity changed/);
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
  const { owner, review, root, access, file, writer, settings } = await interruptedEdit();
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

it.each(["copy", "edit", "bom", "stage", "backup", "link", "scope", "vault", "request"])(
  "leaves the original receipt locked when review detects a changed %s",
  async (kind) => {
    const { owner, review, root, access, file, writer } = await interruptedEdit();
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
  const { owner, review, state } = await interruptedEdit();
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
    const { owner, review, root, writer } = await interruptedEdit({ citation });
    const { hash } = recoverDevice(review, owner);
    writeFileSync(path.join(root, "private", "artifacts/source.txt"), "Changed");
    expect(() => recoverDevice({ ...review, apply: hash }, owner)).toThrow(/Evidence hash/);
    expect(() => writer.assertReadable()).toThrow(/root identity changed/);
  },
);

it.each(["checkpoint", "extra", "batch", "registry"])(
  "refuses a reviewed plan after a %s change",
  async (kind) => {
    const { owner, review, state } = await interruptedEdit();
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
