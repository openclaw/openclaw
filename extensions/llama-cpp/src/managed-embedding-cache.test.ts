import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createPluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-store-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import * as llamaServerInstall from "./llama-server-install.js";
import { ensureLlamaCppModel } from "./managed-server.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sha256Text = (value: string) => createHash("sha256").update(value).digest("hex");

afterEach(() => {
  vi.restoreAllMocks();
});

it("keeps case-equivalent embedding downloads distinct and available offline", async () => {
  const cacheDir = tempDirs.make("llama-embedding-downloads-");
  const a = "https://one.example/Model.gguf";
  const b = "https://two.example/model.gguf";
  for (const name of ["Model.gguf", "model.gguf"]) {
    await fs.writeFile(path.join(cacheDir, name), "GGUF-A");
  }
  let firstWeights = true;
  const fetch = vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async ({ url }) => {
    const legacy = url === a && firstWeights;
    const bytes = legacy ? "GGUF-A" : "GGUF-B";
    return {
      finalUrl: url,
      release: async () => {},
      response: new Response(legacy ? "" : bytes, {
        headers: { "x-checksum-sha256": sha256Text(bytes) },
      }),
    };
  });
  const load = (source: string, download: boolean) =>
    ensureLlamaCppModel({ source, cacheDir, download, purpose: "embedding" });
  const [cached] = await Promise.all([load(a, true), load(a, true)]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(cached).toBe(path.join(cacheDir, "Model.gguf"));
  expect(await fs.readFile(await load(b, true), "utf8")).toBe("GGUF-B");
  expect(await fs.readFile(await load(a, false), "utf8")).toBe("GGUF-A");
  firstWeights = false;
  await fs.writeFile(cached, "GGUF-B");
  await expect(load(a, false)).rejects.toThrow("not cached");
  fetch.mockClear();
  expect(await fs.readFile(await load(a, true), "utf8")).toBe("GGUF-B");
  expect(fetch).toHaveBeenCalledTimes(1);
  await fs.mkdir(path.join(cacheDir, "directory.gguf"));
  expect(await fs.readFile(await load("https://two.example/directory.gguf", true), "utf8")).toBe(
    "GGUF-B",
  );
});

it("reuses the indexed HTTPS digest even with another verified file and an unreadable flat cache", async () => {
  const cacheDir = tempDirs.make("llama-embedding-indexed-");
  const source = "https://models.example/Model.gguf";
  const directory = path.join(cacheDir, "embeddings", sha256Text(source));
  for (const bytes of ["GGUF-alpha", "GGUF-bravo"]) {
    const digest = sha256Text(bytes);
    await fs.mkdir(path.join(directory, digest), { recursive: true });
    await fs.writeFile(path.join(directory, digest, "Model.gguf"), bytes);
  }
  const flat = path.join(cacheDir, "Model.gguf");
  await fs.writeFile(flat, "old");
  const hashFile = llamaServerInstall.sha256File;
  vi.spyOn(llamaServerInstall, "sha256File").mockImplementation((file, signal) =>
    file === flat
      ? Promise.reject(Object.assign(new Error("unreadable"), { code: "EACCES" }))
      : hashFile(file, signal),
  );
  const options = { cacheDir, source, download: false, purpose: "embedding" as const };
  const indexedSha256 = sha256Text("GGUF-bravo");
  await expect(ensureLlamaCppModel(options)).rejects.toThrow("<publisher-sha256>");
  const receipts = createPluginStateKeyedStore<string>("llama-cpp", {
    namespace: "embedding-gguf-digests",
    retention: "retained",
  });
  expect(await receipts.lookup(sha256Text(JSON.stringify([flat, source])))).toBeUndefined();
  await expect(ensureLlamaCppModel({ ...options, indexedSha256 })).resolves.toBe(
    path.join(directory, indexedSha256, "Model.gguf"),
  );
  await expect(ensureLlamaCppModel(options)).resolves.toBe(
    path.join(directory, indexedSha256, "Model.gguf"),
  );
  await fs.unlink(path.join(directory, indexedSha256, "Model.gguf"));
  await expect(ensureLlamaCppModel({ ...options, indexedSha256 })).rejects.toThrow(indexedSha256);
  vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockResolvedValue({
    finalUrl: source,
    release: async () => {},
    response: new Response("", { headers: { "x-checksum-sha256": sha256Text("GGUF-alpha") } }),
  });
  await expect(ensureLlamaCppModel({ ...options, indexedSha256, download: true })).resolves.toBe(
    path.join(directory, sha256Text("GGUF-alpha"), "Model.gguf"),
  );
  await expect(ensureLlamaCppModel({ ...options, indexedSha256 })).resolves.toBe(
    path.join(directory, sha256Text("GGUF-alpha"), "Model.gguf"),
  );
  vi.mocked(llamaServerInstall.sha256File).mockRestore();
  await fs.writeFile(flat, "GGUF-bravo");
  await fs.writeFile(path.join(directory, indexedSha256, "Model.gguf"), "damaged");
  await expect(ensureLlamaCppModel({ ...options, indexedSha256 })).resolves.toBe(flat);
  await fs.rm(path.join(directory, indexedSha256), { recursive: true });
  const sources = path.dirname(directory);
  await fs.chmod(sources, 0o555);
  try {
    await expect(ensureLlamaCppModel({ ...options, indexedSha256 })).resolves.toBe(flat);
    const otherSource = { ...options, source: "https://another.example/Model.gguf" };
    await expect(ensureLlamaCppModel(otherSource)).rejects.toThrow("<publisher-sha256>");
    vi.mocked(ssrfRuntime.fetchWithSsrFGuard).mockResolvedValue({
      finalUrl: otherSource.source,
      release: async () => {},
      response: new Response("", { headers: { "x-checksum-sha256": indexedSha256 } }),
    });
    await expect(ensureLlamaCppModel({ ...otherSource, download: true })).resolves.toBe(flat);
    expect(await fs.readdir(sources)).toEqual([path.basename(directory)]);
  } finally {
    await fs.chmod(sources, 0o755);
  }
});
