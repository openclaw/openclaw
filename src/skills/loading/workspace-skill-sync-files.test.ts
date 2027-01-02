import { chmodSync, existsSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { configureFsSafeNative, getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { sha256File } from "@openclaw/fs-safe/durability";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { root, type Root } from "@openclaw/fs-safe/root";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as removal from "../../infra/fs-safe-remove.js";
import * as nodeFiles from "../../shared/sandbox-node-runtime-files.js";
import {
  SANDBOX_NODE_DIRECTORY,
  sandboxNodeExecutable,
} from "../../shared/sandbox-node-runtime.js";
import { prepareSkillBundle } from "../library/bundle.js";
import { createSkillsFilesystemOperations } from "../runtime/discovery-filesystem.js";
import { projectSandboxSkillFiles } from "./workspace-skill-runtime-generation.js";
import { runSkillsSyncFilesystem } from "./workspace-skill-sync-files.js";

vi.mock("@openclaw/fs-safe/durability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/durability")>()),
  sha256File: vi.fn(),
}));
const temporary = useAutoCleanupTempDirTracker(afterEach);

function stagingContains(directory: string, file: string) {
  return readdirSync(directory).some(
    (name) =>
      name.startsWith(".skill-stage-") && existsSync(path.join(directory, name, "payload", file)),
  );
}

it("hashes one file at a time and leaves no hash running after a failure", async () => {
  const directory = temporary.make("skills-hash-settlement-");
  const source = path.join(directory, "source.txt");
  const prepared = await runSkillsSyncFilesystem(
    { operation: "prepare", directory: path.join(directory, "target") },
    () => {},
    () => {},
  );
  const destination = path.join(prepared.target.directory, "copy.txt");
  await fs.writeFile(source, "same");
  await fs.writeFile(destination, "same");
  const entered = createDeferred();
  const sourceHash = createDeferred<Awaited<ReturnType<typeof sha256File>>>();
  vi.mocked(sha256File).mockImplementationOnce(() => {
    entered.resolve();
    return sourceHash.promise;
  });
  const failure = new Error("source hash failed");
  const operation = runSkillsSyncFilesystem(
    { operation: "copy", target: prepared.target, source, destination, reconcile: true },
    () => {},
    () => {},
  ).catch((error: unknown) => error);
  await entered.promise;
  await nextEventLoopTurn();
  expect(sha256File).toHaveBeenCalledTimes(1);
  sourceHash.reject(failure);
  expect(await operation).toBe(failure);
  expect(sha256File).toHaveBeenCalledTimes(1);
});

it.for(["permission", "mismatch", "authority"])(
  "settles helper staging while preserving the owning refusal (%s)",
  async (failure, context) => {
    if (failure === "permission" && (process.platform === "win32" || process.getuid?.() === 0)) {
      context.skip("Directory mode denial requires a non-root POSIX process.");
      return;
    }
    const directory = temporary.make("skills-generation-refusal-");
    const prepared = await runSkillsSyncFilesystem(
      { operation: "prepare", directory },
      () => {},
      () => {},
    );
    const files = [
      {
        path: "SKILL.md",
        content: "---\nname: demo\ndescription: Qualified helper\n---\n",
        encoding: "utf8" as const,
      },
      { path: "helper.mjs", content: "qualified", encoding: "utf8" as const },
    ];
    const revision = prepareSkillBundle(files).revision;
    const destination = path.join(directory, "generation");
    const refused = Object.assign(new Error("Generation authority refused"), { code: "ENOSPC" });
    let guarded = false;
    const operation = runSkillsSyncFilesystem(
      {
        operation: "generation",
        target: prepared.target,
        destination,
        files,
        revision: failure === "mismatch" ? "0".repeat(64) : revision,
      },
      () => {
        if (failure === "authority") {
          guarded ||= stagingContains(directory, "SKILL.md");
          if (guarded) {
            throw refused;
          }
          return;
        }
        if (guarded || failure === "mismatch") {
          return;
        }
        const staging = readdirSync(directory).find((name) => name.startsWith(".skill-stage-"));
        if (staging) {
          guarded = true;
          chmodSync(path.join(directory, staging), 0o555);
        }
      },
      () => {},
    );
    if (failure === "authority") {
      await expect(operation).rejects.toBe(refused);
    } else {
      await expect(operation).resolves.toEqual({
        generation: {
          ok: false,
          error: failure === "permission" ? "write-failed" : "content-mismatch",
        },
      });
    }
    expect(
      (await fs.readdir(directory)).filter((name) => name.startsWith(".skill-stage-")),
    ).toEqual([]);
    await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      runSkillsSyncFilesystem(
        { operation: "generation", target: prepared.target, destination, files, revision },
        () => {},
        () => {},
      ),
    ).resolves.toEqual({ generation: { ok: true, value: undefined } });
    expect(await fs.readFile(path.join(destination, "helper.mjs"), "utf8")).toBe("qualified");
  },
);

it.for(["hardlink", "symlink", "not-file", "permission"] as const)(
  "rejects a retained license with a %s refusal on warm and cold verification",
  async (problem, context) => {
    if (problem === "permission" && (process.platform === "win32" || process.getuid?.() === 0)) {
      context.skip("File mode denial requires a non-root POSIX process.");
      return;
    }
    const { directory, license, target, arch } = await retirementFixture();
    await fs.writeFile(license, "notice");
    using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
    const verify = (cachedStamp?: string) =>
      runSkillsSyncFilesystem(
        { operation: "verify-node", target, arch, cachedStamp },
        () => {},
        () => {},
      );
    const ready = await verify();
    if (!ready || !("executable" in ready)) {
      throw new Error("Expected the initial runtime to verify");
    }
    const saved = problem === "permission" ? license : path.join(directory, "saved-license");
    if (problem === "permission") {
      await fs.chmod(license, 0);
    } else {
      await fs.rename(license, saved);
      if (problem === "not-file") {
        await fs.mkdir(license);
      } else if (problem === "hardlink") {
        await fs.link(saved, license);
      } else {
        const folder = path.join(directory, "other");
        await fs.mkdir(folder);
        await fs.symlink(folder, license, process.platform === "win32" ? "junction" : "dir");
      }
    }
    try {
      const code =
        problem === "permission"
          ? expect.stringMatching(/^(?:EACCES|EPERM|permission-denied)$/u)
          : problem;
      for (const stamp of [ready.stamp, undefined]) {
        await expect(verify(stamp)).rejects.toMatchObject({
          code: "SANDBOX_NODE_REPAIR_REQUIRED",
          message: expect.stringContaining(
            problem === "permission" ? "Node unreadable" : "Node changed",
          ),
          cause: { code },
        });
      }
      expect(digest).toHaveBeenCalledOnce();
    } finally {
      if (problem === "permission") {
        await fs.chmod(license, 0o600);
      }
    }
    expect(await fs.readFile(saved, "utf8")).toBe("notice");
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a retained Node without execute bits before reuse or staging",
  async () => {
    const directory = temporary.make("skills-node-permissions-");
    const { target } = await runSkillsSyncFilesystem(
      { operation: "prepare", directory },
      () => {},
      () => {},
    );
    const file = path.join(directory, sandboxNodeExecutable("x64"));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "unchanged", { mode: 0o555 });
    await fs.writeFile(path.join(path.dirname(file), "..", "LICENSE"), "notice");
    const digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
    const verify = (cachedStamp?: string) =>
      runSkillsSyncFilesystem(
        { operation: "verify-node", target, arch: "x64", cachedStamp },
        () => {},
        () => {},
      );
    try {
      const ready = await verify();
      if (!ready || !("executable" in ready)) {
        throw new Error("Expected the initial runtime to verify");
      }
      expect(await verify(ready.stamp)).toEqual(ready);
      expect(digest).toHaveBeenCalledTimes(1);
      await fs.chmod(file, 0o444);
      await expect(verify(ready.stamp)).rejects.toMatchObject({
        code: "SANDBOX_NODE_REPAIR_REQUIRED",
        message: expect.stringContaining("not executable"),
      });
      await expect(verify()).rejects.toThrow("not executable");
      await expect(
        runSkillsSyncFilesystem(
          { operation: "stage-node", target, packageRoot: directory, arch: "x64" },
          () => {},
          () => {},
        ),
      ).rejects.toThrow("not executable");
      await fs.chmod(file, 0o555);
      expect(await verify()).toMatchObject({ executable: ready.executable });
      await fs.writeFile(
        path.join(path.dirname(file), "..", "LICENSE"),
        Buffer.alloc(1024 * 1024 + 1),
      );
      await expect(verify(ready.stamp)).rejects.toMatchObject({
        code: "SANDBOX_NODE_REPAIR_REQUIRED",
        message: expect.stringContaining("Node changed"),
      });
    } finally {
      digest.mockRestore();
    }
  },
);

async function retirementFixture() {
  const directory = temporary.make("skills-runtime-retirement-");
  const { target } = await runSkillsSyncFilesystem(
    { operation: "prepare", directory },
    () => {},
    () => {},
  );
  const arch = "x64" as const;
  const executable = sandboxNodeExecutable(arch);
  const binary = path.join(directory, executable);
  const license = path.join(path.dirname(binary), "..", "LICENSE");
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, "runtime", { mode: 0o555 });
  const runtime = {
    kind: "bundled",
    executable: `/workspace/skills/${executable}`,
    family: "node",
  } as const;
  const document = projectSandboxSkillFiles(
    [
      {
        path: "SKILL.md",
        encoding: "utf8",
        content: "---\nname: demo\ndescription: Replacement\n---\n",
      },
    ],
    runtime,
  )[0]!.content;
  const revision = prepareSkillBundle([
    { path: "SKILL.md", content: document, encoding: "utf8" },
  ]).revision;
  const slot = { identity: "demo", contextKey: "a".repeat(64), skillName: "demo" };
  const current = {
    ...slot,
    origin: "skills/demo",
    destination: "current",
    revision,
    sourceRevision: revision,
    runtime,
  };
  const old = ["previous", "legacy"];
  for (const name of [...old, current.destination]) {
    await fs.mkdir(path.join(directory, name));
    await fs.writeFile(path.join(directory, name, "SKILL.md"), document);
  }
  const manifest = path.join(directory, ".openclaw-sync.json");
  const saved = JSON.stringify({
    destinations: { demo: current.destination },
    runtime: {
      generations: [{ ...current, destination: "previous" }, current],
      legacyRetirements: [{ ...slot, destination: "legacy", replacement: current.destination }],
    },
  });
  await fs.writeFile(manifest, saved);
  const retire = (qualified = [current], assertCurrent: () => void = () => {}) =>
    runSkillsSyncFilesystem(
      { operation: "retire-generations", target, qualified },
      assertCurrent,
      () => {},
    );
  return { arch, current, directory, document, license, manifest, old, retire, saved, target };
}

it.each(["license", "instructions"] as const)(
  "rechecks an idle guest's %s before deleting a shared helper",
  async (changed) => {
    const { current, directory, license, manifest, target } = await retirementFixture();
    await fs.writeFile(license, "notice");
    using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
    const runtime = { kind: "installed", family: "bun", executable: "/usr/bin/bun" } as const;
    const files = projectSandboxSkillFiles(
      [{ path: "SKILL.md", content: "guest B", encoding: "utf8" }],
      runtime,
    );
    const peer = {
      ...current,
      contextKey: "b".repeat(64),
      destination: "peer",
      revision: prepareSkillBundle(files).revision,
      runtime,
    };
    await fs.mkdir(path.join(directory, peer.destination));
    await fs.writeFile(path.join(directory, peer.destination, "SKILL.md"), files[0]!.content);
    const selections = [current, peer].map(({ contextKey, destination, identity, skillName }) => ({
      contextKey,
      destination,
      identity,
      skillName,
    }));
    const registeredConsumers = ["c".repeat(64), "d".repeat(64)];
    const legacyRetirements = selections.map((row, index) => ({
      ...row,
      consumer: registeredConsumers[index],
      destination: "legacy",
      replacement: row.destination,
    }));
    await fs.writeFile(
      manifest,
      JSON.stringify({
        destinations: { demo: peer.destination },
        runtime: { generations: [current, peer], selections, legacyRetirements },
      }),
    );
    const retire = (generation: typeof current | typeof peer) =>
      runSkillsSyncFilesystem(
        { operation: "retire-generations", target, qualified: [generation], registeredConsumers },
        () => {},
        () => {},
      );
    const legacy = path.join(directory, "legacy", "SKILL.md");
    await retire(current);
    await fs.access(legacy);
    expect(digest).toHaveBeenCalledOnce();
    const file =
      changed === "license" ? license : path.join(directory, current.destination, "SKILL.md");
    await fs.rename(file, file + ".saved");
    await retire(peer);
    await fs.access(legacy);
    await fs.rename(file + ".saved", file);
    await retire(peer);
    await fs.access(legacy);
    await retire(current);
    await expect(fs.access(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("requires a fresh replacement when an unowned row has one registered guest left", async () => {
  const { current, directory, license, manifest, target } = await retirementFixture();
  await fs.writeFile(license, "notice");
  using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
  const legacy = path.join(directory, "legacy", "SKILL.md");
  const remaining = "b".repeat(64);
  const retire = (registeredConsumers: string[], qualified = [current]) =>
    runSkillsSyncFilesystem(
      { operation: "retire-generations", target, qualified, registeredConsumers },
      () => {},
      () => {},
    );
  await retire(["a".repeat(64), remaining]);
  await fs.access(legacy);
  expect(JSON.parse(await fs.readFile(manifest, "utf8")).runtime.legacyRetirements).toHaveLength(1);
  await retire([remaining], [{ ...current, sourceRevision: "e".repeat(64) }]);
  await fs.access(legacy);
  await retire([remaining]);
  expect(digest).toHaveBeenCalledTimes(2);
  await expect(fs.access(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  expect(JSON.parse(await fs.readFile(manifest, "utf8")).runtime).toEqual({
    generations: [current],
  });
});

it("keeps the last reference after a guest departs while retiring an unrelated helper", async () => {
  const { current, directory, document, license, manifest, saved, target } =
    await retirementFixture();
  await fs.writeFile(license, "notice");
  using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
  const state = JSON.parse(saved);
  const remaining = "b".repeat(64);
  const retired = {
    contextKey: "c".repeat(64),
    identity: "sibling",
    skillName: "sibling",
    destination: "legacy",
    consumer: "d".repeat(64),
    replacement: "new-sibling",
    qualified: true,
  };
  state.runtime.legacyRetirements = [retired];
  await fs.writeFile(manifest, JSON.stringify(state));
  await runSkillsSyncFilesystem(
    {
      operation: "retire-generations",
      target,
      qualified: [current],
      registeredConsumers: [remaining],
    },
    () => {},
    () => {},
  );
  expect(digest).toHaveBeenCalledOnce();
  await expect(fs.access(path.join(directory, "previous"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const next = JSON.parse(await fs.readFile(manifest, "utf8"));
  expect(next.runtime.legacyRetirements).toMatchObject([{ destination: "legacy" }]);
  expect(next.runtime.legacyRetirements[0].qualified).toBeUndefined();
  expect(await fs.readFile(path.join(directory, "legacy", "SKILL.md"), "utf8")).toBe(document);
});

it("retires older helpers only after the replacement runtime and its license verify", async () => {
  const { arch, current, directory, document, license, manifest, old, retire, saved } =
    await retirementFixture();
  await retire([]);
  await retire([{ ...current, sourceRevision: "e".repeat(64) }]);
  expect(await fs.readFile(manifest, "utf8")).toBe(saved);
  for (const state of ["missing", "damaged"]) {
    if (state === "damaged") {
      await fs.writeFile(license, "damaged");
    }
    await retire();
    expect(await fs.readFile(manifest, "utf8")).toBe(saved);
    for (const name of old) {
      expect(await fs.readFile(path.join(directory, name, "SKILL.md"), "utf8")).toBe(document);
    }
  }
  await fs.writeFile(license, "notice");
  using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
  await retire();
  expect(digest).toHaveBeenCalledExactlyOnceWith(
    { executable: Buffer.from("runtime"), license: Buffer.from("notice") },
    arch,
  );
  for (const name of old) {
    await expect(fs.access(path.join(directory, name))).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(JSON.parse(await fs.readFile(manifest, "utf8")).runtime).toEqual({
    generations: [current],
  });
  expect(await fs.readFile(path.join(directory, current.destination, "SKILL.md"), "utf8")).toBe(
    document,
  );
});

it("retries a partially removed generation but never defers a refusal of authority", async () => {
  const { current, directory, license, manifest, retire, saved } = await retirementFixture();
  await fs.writeFile(license, "notice");
  using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
  const refused = Object.assign(new Error("ownership changed"), { code: "EACCES" });
  const remove = removal.removePathWithinRoot;
  using attempt = vi.spyOn(removal, "removePathWithinRoot");
  let denied = false;
  attempt.mockImplementationOnce(async (params) => {
    denied = true;
    params.assertBeforeMutation?.();
    throw new Error("unexpected mutation");
  });
  await expect(
    retire([current], () => {
      if (denied) {
        denied = false;
        throw refused;
      }
    }),
  ).rejects.toBe(refused);
  attempt.mockImplementationOnce(remove).mockRejectedValueOnce(
    new FsSafeError("permission-denied", "read only", {
      cause: Object.assign(new Error("denied"), { code: "EACCES" }),
    }),
  );
  await expect(retire()).resolves.toEqual({ retirementDeferred: "EACCES" });
  expect(await fs.readFile(manifest, "utf8")).toBe(saved);
  await expect(fs.access(path.join(directory, "previous"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await fs.access(path.join(directory, "legacy", "SKILL.md"));
  await fs.access(path.join(directory, current.destination, "SKILL.md"));
  await retire();
  expect(digest).toHaveBeenCalled();
  await expect(fs.access(path.join(directory, "legacy"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(JSON.parse(await fs.readFile(manifest, "utf8")).runtime).toEqual({
    generations: [current],
  });
});

it.each(["previous", "published", "unexpected"])(
  "checks the %s manifest after a retirement write error",
  async (state) => {
    const { directory, license, manifest, retire, current } = await retirementFixture();
    await fs.writeFile(license, "notice");
    using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
    const prototype = Object.getPrototypeOf(await root(directory)) as Root;
    const failed = Object.assign(new Error("write interrupted"), { code: "EIO" });
    using write = vi.spyOn(prototype, "writeJson").mockImplementationOnce(async function (
      this: Root,
      file,
      value,
      options,
    ) {
      if (state === "published") {
        await this.writeJson(file, value, options);
      } else if (state === "unexpected") {
        await fs.writeFile(manifest, JSON.stringify({ unrelated: true }));
      }
      throw failed;
    });
    if (state === "unexpected") {
      await expect(retire()).rejects.toBe(failed);
    } else {
      await expect(retire()).resolves.toEqual({ retirementDeferred: "EIO" });
      await retire();
      expect(JSON.parse(await fs.readFile(manifest, "utf8")).runtime).toEqual({
        generations: [current],
      });
    }
    expect(digest).toHaveBeenCalled();
    expect(write).toHaveBeenCalled();
    await fs.access(path.join(directory, current.destination, "SKILL.md"));
  },
);

it.each(["existing", "canceled", "mismatch"])(
  "protects portable publication and allows retry after %s",
  async (failure) => {
    const directory = temporary.make("skills-exclusive-");
    const native = getFsSafeNativeConfig();
    try {
      configureFsSafeNative({ mode: "off" });
      const { target } = await runSkillsSyncFilesystem(
        { operation: "prepare", directory },
        () => {},
        () => {},
      );
      const destination = path.join(directory, "replacement");
      const files = [
        {
          path: "SKILL.md",
          encoding: "utf8" as const,
          content: "---\nname: demo\ndescription: Demo helper\n---\n",
        },
        { path: "scripts/helper.mjs", encoding: "utf8" as const, content: "helper" },
      ];
      const revision = prepareSkillBundle(files).revision;
      const helper = path.join(destination, "scripts/helper.mjs");
      const document = path.join(destination, "SKILL.md");
      const refused = new Error("Publication canceled");
      let cancel = failure === "canceled";
      const run = (expected = revision) =>
        runSkillsSyncFilesystem(
          { operation: "generation", target, destination, files, revision: expected },
          () => {
            if (cancel && existsSync(helper)) {
              expect(existsSync(document)).toBe(false);
              throw refused;
            }
          },
          () => {},
        );
      if (failure === "existing") {
        await fs.mkdir(destination);
        await fs.writeFile(document, "in use");
        await expect(run()).rejects.toMatchObject({ code: "already-exists" });
        expect(await fs.readFile(document, "utf8")).toBe("in use");
        expect(await fs.readdir(destination)).toEqual(["SKILL.md"]);
        await fs.rename(destination, path.join(directory, "prior"));
      } else if (failure === "canceled") {
        await expect(run()).rejects.toBe(refused);
        cancel = false;
      } else {
        await expect(run("0".repeat(64))).resolves.toMatchObject({
          generation: { ok: false, error: "content-mismatch" },
        });
      }
      expect(existsSync(destination)).toBe(false);
      await expect(run()).resolves.toMatchObject({ generation: { ok: true } });
      expect(await fs.readFile(helper, "utf8")).toBe("helper");
      expect(await fs.readFile(document, "utf8")).toEqual(files[0]!.content);
    } finally {
      configureFsSafeNative(native);
    }
  },
);

it.each(["before", "acquiring", "running"] as const)(
  "cancels runtime verification %s worker dispatch and waits for started work to settle",
  async (phase) => {
    const directory = temporary.make("skills-node-deadline-");
    const { target } = await runSkillsSyncFilesystem(
      { operation: "prepare", directory },
      () => {},
      () => {},
    );
    const controller = new AbortController();
    const reason = new Error("Sandbox turn canceled");
    const entered = createDeferred();
    const finish = createDeferred();
    let acquired = false;
    let dispatched: { signal?: AbortSignal; timeoutMs?: number } | undefined;
    const worker = createSkillsFilesystemOperations(async () => {
      acquired = true;
      if (phase === "acquiring") {
        entered.resolve();
        await finish.promise;
      }
      return {
        run: async (_request, options) => {
          dispatched = options;
          entered.resolve();
          await finish.promise;
          throw new Error("worker canceled");
        },
      };
    });
    if (phase === "before") {
      controller.abort(reason);
    }
    let settled = false;
    const response = worker
      .syncSkillsFilesystem(
        { operation: "verify-node", target, arch: "arm64" },
        undefined,
        () => {},
        undefined,
        { signal: controller.signal, timeoutMs: 3_000 },
      )
      .finally(() => {
        settled = true;
      })
      .catch((error: unknown) => error);
    try {
      if (phase !== "before") {
        await entered.promise;
        controller.abort(reason);
      }
      await nextEventLoopTurn();
      expect(acquired).toBe(phase !== "before");
      expect(settled).toBe(phase !== "running");
      if (phase === "running") {
        expect(dispatched).toMatchObject({ signal: controller.signal, timeoutMs: 3_000 });
      } else {
        expect(dispatched).toBeUndefined();
      }
    } finally {
      finish.resolve();
    }
    expect(await response).toBe(reason);
  },
);

it("publishes the portable runtime only with its license and removes a canceled first attempt", async () => {
  const directory = temporary.make("skills-portable-node-");
  const native = getFsSafeNativeConfig();
  const payload = { executable: Buffer.from("runtime"), license: Buffer.from("notice") };
  using source = vi.spyOn(nodeFiles, "readSandboxNodePayload").mockResolvedValue(payload);
  using digest = vi.spyOn(nodeFiles, "verifySandboxNodePayload").mockImplementation(() => {});
  try {
    configureFsSafeNative({ mode: "off" });
    const { target } = await runSkillsSyncFilesystem(
      { operation: "prepare", directory },
      () => {},
      () => {},
    );
    const relative = sandboxNodeExecutable("arm64");
    const executable = path.join(directory, relative);
    const generation = path.dirname(path.dirname(executable));
    const license = path.join(generation, "LICENSE");
    const refusal = new Error("Canceled during runtime publication");
    source.mockImplementationOnce(async () => {
      expect(existsSync(generation)).toBe(false);
      return payload;
    });
    let stop = true;
    const stage = () =>
      runSkillsSyncFilesystem(
        { operation: "stage-node", target, packageRoot: directory, arch: "arm64" },
        () => {
          if (existsSync(executable)) {
            expect(existsSync(license)).toBe(true);
          }
          if (stop && existsSync(license)) {
            throw refusal;
          }
        },
        () => {},
      );
    await expect(stage()).rejects.toBe(refusal);
    expect(existsSync(generation)).toBe(false);
    stop = false;
    await expect(stage()).resolves.toMatchObject({ executable: relative });
    await expect(stage()).resolves.toMatchObject({ executable: relative });
    expect(source).toHaveBeenCalledTimes(2);
    expect(digest).toHaveBeenCalledWith(payload, "arm64");
    expect(await fs.readFile(executable)).toEqual(payload.executable);
    expect(await fs.readFile(license)).toEqual(payload.license);
    await fs.unlink(executable);
    const before = await fs.stat(license);
    await expect(stage()).rejects.toMatchObject({ code: "SANDBOX_NODE_REPAIR_REQUIRED" });
    expect(existsSync(executable)).toBe(false);
    expect((await fs.stat(license)).ino).toBe(before.ino);
    expect(await fs.readFile(license)).toEqual(payload.license);
    expect(source).toHaveBeenCalledTimes(2);
  } finally {
    configureFsSafeNative(native);
  }
});

it.each(["bin", "bin/node"])(
  "retires private Node staging after permanent cancellation at %s",
  async (step) => {
    const directory = temporary.make("skills-node-cancel-");
    const { target } = await runSkillsSyncFilesystem(
      { operation: "prepare", directory },
      () => {},
      () => {},
    );
    const payload = vi.spyOn(nodeFiles, "readSandboxNodePayload").mockResolvedValue({
      executable: Buffer.from("staged executable"),
      license: Buffer.from("staged license"),
    });
    const refused = new Error("Publication cancelled");
    let cancelled = false;
    try {
      await expect(
        runSkillsSyncFilesystem(
          { operation: "stage-node", target, packageRoot: directory, arch: "x64" },
          () => {
            cancelled ||= stagingContains(directory, step);
            if (cancelled) {
              throw refused;
            }
          },
          () => {},
        ),
      ).rejects.toBe(refused);
      expect(payload).toHaveBeenCalledTimes(1);
      expect((await fs.readdir(directory)).toSorted()).toEqual([
        ".gitignore",
        SANDBOX_NODE_DIRECTORY,
      ]);
      expect(await fs.readdir(path.join(directory, SANDBOX_NODE_DIRECTORY))).toEqual([]);
    } finally {
      payload.mockRestore();
    }
  },
);
