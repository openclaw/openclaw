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

function publisherResponse(url: string, weights: string, body = "") {
  return {
    finalUrl: url,
    release: async () => {},
    response: new Response(body, { headers: { "x-checksum-sha256": sha256Text(weights) } }),
  };
}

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
    return publisherResponse(url, bytes, legacy ? "" : bytes);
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
  const load = (indexedSha256?: string, download = false, url = source) =>
    ensureLlamaCppModel({ cacheDir, source: url, download, purpose: "embedding", indexedSha256 });
  const target = (bytes: string) => path.join(directory, sha256Text(bytes), "Model.gguf");
  const indexed = sha256Text("GGUF-bravo");
  await expect(load()).rejects.toThrow("<publisher-sha256>");
  const receipts = createPluginStateKeyedStore<string>("llama-cpp", {
    namespace: "embedding-gguf-digests",
    retention: "retained",
  });
  expect(await receipts.lookup(sha256Text(JSON.stringify([flat, source])))).toBeUndefined();
  await expect(load(indexed)).resolves.toBe(target("GGUF-bravo"));
  await expect(load()).resolves.toBe(target("GGUF-bravo"));
  await fs.unlink(target("GGUF-bravo"));
  await expect(load(indexed)).rejects.toThrow(indexed);
  const fetch = vi
    .spyOn(ssrfRuntime, "fetchWithSsrFGuard")
    .mockResolvedValue(publisherResponse(source, "GGUF-alpha"));
  await expect(load(indexed, true)).resolves.toBe(target("GGUF-alpha"));
  await expect(load(indexed)).resolves.toBe(target("GGUF-alpha"));
  vi.mocked(llamaServerInstall.sha256File).mockRestore();
  await fs.writeFile(flat, "GGUF-bravo");
  await fs.writeFile(target("GGUF-bravo"), "damaged");
  await expect(load(indexed)).resolves.toBe(flat);
  await fs.rm(path.dirname(target("GGUF-bravo")), { recursive: true });
  const sources = path.dirname(directory);
  await fs.chmod(sources, 0o555);
  try {
    await expect(load(indexed)).resolves.toBe(flat);
    const other = "https://another.example/Model.gguf";
    await expect(load(undefined, false, other)).rejects.toThrow("<publisher-sha256>");
    fetch.mockResolvedValue(publisherResponse(other, "GGUF-bravo"));
    await expect(load(undefined, true, other)).resolves.toBe(flat);
    expect(await fs.readdir(sources)).toEqual([path.basename(directory)]);
  } finally {
    await fs.chmod(sources, 0o755);
  }
});
