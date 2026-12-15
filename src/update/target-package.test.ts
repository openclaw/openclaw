import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMockHttp } from "../test-utils/mock-http.js";
import { resolveTarget } from "./target.js";

const packNpmSpecToArchive = vi.hoisted(() => vi.fn());

vi.mock("../infra/install-source-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-source-utils.js")>()),
  packNpmSpecToArchive,
}));

const http = useMockHttp();

it.each(["2027.1.1-a.tgz", "2027.1.1-a.tar", "2027.1.1+a.TAR.GZ", "latest"])(
  "refuses registry version %s before it becomes a package spec",
  async (version) => {
    http.intercept({
      url: "https://registry.npmjs.org/openclaw/latest",
      reply: { json: { version, engines: { node: ">=24" } } },
    });
    await expect(resolveTarget({ kind: "package", channel: "stable" })).rejects.toThrow(
      "package registry returned an invalid version",
    );
  },
);

it.each(["2026.12.3", "2026.12.3-beta.1", "2026.12.3+build.1"])(
  "pins legitimate registry version %s",
  async (version) => {
    http.intercept({
      url: "https://registry.npmjs.org/openclaw/preview",
      reply: { json: { version, engines: { node: ">=24" } } },
    });
    await expect(
      resolveTarget({ kind: "package", channel: "stable", tag: "preview" }),
    ).resolves.toMatchObject({ kind: "package", spec: `openclaw@${version}`, version });
  },
);

describe("local package archives", () => {
  const exec = promisify(execFile);
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-target-archive-"));
    packNpmSpecToArchive.mockReset();
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeArchive(name: string, top: string, manifest: object): Promise<string> {
    const source = path.join(root, `${name}-source`, top);
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "package.json"), JSON.stringify(manifest));
    const archive = path.join(root, name);
    await exec("tar", ["-czf", archive, "-C", path.dirname(source), top]);
    return archive;
  }

  it("stages an npm-packed archive without packing it again", async () => {
    const archive = await writeArchive("openclaw.tgz", "package", {
      name: "openclaw",
      version: "2027.1.2",
      engines: { node: ">=24" },
    });
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);

    const target = await resolveTarget({
      kind: "package",
      channel: "stable",
      tag: archive,
      staging,
    });

    expect(packNpmSpecToArchive).not.toHaveBeenCalled();
    expect(target).toMatchObject({
      kind: "package",
      spec: archive,
      version: "2027.1.2",
      archivePath: path.join(staging, "openclaw.tgz"),
    });
    expect(await fs.readFile(path.join(staging, "openclaw.tgz"))).toEqual(
      await fs.readFile(archive),
    );
  });

  it("stages a comma-named archive under an npm-safe name", async () => {
    const archive = await writeArchive("openclaw,preview.tgz", "package", {
      name: "openclaw",
      version: "2027.1.2",
    });
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);

    const target = await resolveTarget({
      kind: "package",
      channel: "stable",
      tag: archive,
      staging,
    });

    expect(packNpmSpecToArchive).not.toHaveBeenCalled();
    expect(target).toMatchObject({
      kind: "package",
      spec: archive,
      version: "2027.1.2",
      archivePath: path.join(staging, "openclaw.tgz"),
    });
    expect(await fs.readdir(staging)).toEqual(["openclaw.tgz"]);
    expect(await fs.readFile(path.join(staging, "openclaw.tgz"))).toEqual(
      await fs.readFile(archive),
    );
  });

  // The lookup, the staged copy and the manifest read all happen in a worker process, so
  // no in-process fs spy can stand in for a slow archive any more. What is still owned
  // here is the budget itself: a budget shorter than any possible read must report the
  // timeout rather than quietly fall back to `npm pack`, and must leave nothing staged.
  // A stall the process can survive is covered by target-local-archive-stall.process.test.ts.
  it("reports the update timeout and stages nothing when the budget runs out", async () => {
    const archive = await writeArchive("openclaw.tgz", "package", {
      name: "openclaw",
      version: "2027.1.2",
    });
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);

    await expect(
      resolveTarget({
        kind: "package",
        channel: "stable",
        tag: archive,
        staging,
        timeoutMs: 1,
      }),
    ).rejects.toThrow("exceeded the update timeout");
    expect(packNpmSpecToArchive).not.toHaveBeenCalled();
    expect(await fs.readdir(staging)).toEqual([]);
  });

  it("takes the version from the staged copy and leaves the original in place", async () => {
    const archive = await writeArchive("openclaw.tgz", "package", {
      name: "openclaw",
      version: "2027.1.2",
    });
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);
    // A stale staged archive from an earlier attempt must not be mistaken for this run's
    // copy: reading it would report the abandoned version instead.
    const stale = await writeArchive("stale.tgz", "package", {
      name: "openclaw",
      version: "2027.1.3",
    });
    await fs.copyFile(stale, path.join(staging, "openclaw.tgz"));

    const target = await resolveTarget({
      kind: "package",
      channel: "stable",
      tag: archive,
      staging,
    });

    expect(target).toMatchObject({ version: "2027.1.2" });
    expect(await fs.readFile(path.join(staging, "openclaw.tgz"))).toEqual(
      await fs.readFile(archive),
    );
    await fs.rm(path.join(staging, "openclaw.tgz"));
    expect((await fs.stat(archive)).isFile()).toBe(true);
  });

  it("leaves no copy in staging when it falls back to packing", async () => {
    const archive = await writeArchive("source.tgz", "openclaw-main", {
      name: "openclaw",
      version: "2027.1.2",
    });
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);
    const packed = path.join(staging, "openclaw-2027.1.2.tgz");
    packNpmSpecToArchive.mockImplementation(async () => {
      await fs.copyFile(
        await writeArchive("packed.tgz", "package", { name: "openclaw", version: "2027.1.2" }),
        packed,
      );
      return { ok: true, archivePath: packed, metadata: {} };
    });

    const target = await resolveTarget({
      kind: "package",
      channel: "stable",
      tag: archive,
      staging,
    });

    expect(target).toMatchObject({ archivePath: packed, version: "2027.1.2" });
    expect(await fs.readdir(staging)).toEqual(["openclaw-2027.1.2.tgz"]);
  });

  it("falls back to packing when the local archive is missing", async () => {
    // The worker reports a missing source the same way it reports a bad archive: exit 1. The
    // resolver must read that as "not a local archive" and hand off to `npm pack` rather than
    // surfacing the worker's failure as an update error.
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);
    const packed = path.join(staging, "openclaw-2027.1.2.tgz");
    packNpmSpecToArchive.mockImplementation(async () => {
      await fs.copyFile(
        await writeArchive("packed.tgz", "package", { name: "openclaw", version: "2027.1.2" }),
        packed,
      );
      return { ok: true, archivePath: packed, metadata: {} };
    });

    const target = await resolveTarget({
      kind: "package",
      channel: "stable",
      tag: `file:${path.join(root, "absent.tgz")}`,
      staging,
    });

    expect(packNpmSpecToArchive).toHaveBeenCalledTimes(1);
    expect(target).toMatchObject({ archivePath: packed, version: "2027.1.2" });
    expect(await fs.readdir(staging)).toEqual(["openclaw-2027.1.2.tgz"]);
  });

  it("reads the version of a file: archive in place when nothing is staged", async () => {
    const archive = await writeArchive("openclaw.tgz", "package", {
      name: "openclaw",
      version: "2027.1.2",
    });

    const target = await resolveTarget({
      kind: "package",
      channel: "stable",
      tag: `file:${archive}`,
    });

    expect(packNpmSpecToArchive).not.toHaveBeenCalled();
    expect(target).toMatchObject({ kind: "package", version: "2027.1.2" });
    expect(target).not.toHaveProperty("archivePath");
  });

  it("still packs an archive that is not in npm's package layout", async () => {
    const archive = await writeArchive("source.tgz", "openclaw-main", {
      name: "openclaw",
      version: "2027.1.2",
    });
    const packed = await writeArchive("packed.tgz", "package", {
      name: "openclaw",
      version: "2027.1.2",
    });
    packNpmSpecToArchive.mockResolvedValue({ ok: true, archivePath: packed, metadata: {} });

    const target = await resolveTarget({ kind: "package", channel: "stable", tag: archive });

    expect(packNpmSpecToArchive).toHaveBeenCalledOnce();
    expect(packNpmSpecToArchive.mock.calls[0]?.[0]).toMatchObject({ spec: archive });
    expect(target).toMatchObject({ kind: "package", version: "2027.1.2" });
  });
});
