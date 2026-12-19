import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { runCapability } from "./capability-cli.test-harness.js";
import { ExpectedCliError } from "./expected-cli-error.js";

const mocks = await vi.hoisted(async () => ({
  runtime: (await import("./test-runtime-mock.js")).createInertRuntime(vi),
  resolveLocalCapabilityAgent: vi.fn(),
  generateImage: vi.fn(),
}));

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));
vi.mock("./capability-cli/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./capability-cli/shared.js")>()),
  resolveLocalCapabilityAgent: mocks.resolveLocalCapabilityAgent,
}));
vi.mock("../image-generation/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../image-generation/runtime.js")>()),
  generateImage: mocks.generateImage,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const runImage = (action: string, aspectRatio: string) =>
  runCapability(
    "image",
    action,
    "--prompt",
    "portrait",
    "--model",
    "openai/gpt-image-1.5",
    ...(action === "edit" ? ["--file", "unused.png"] : []),
    "--aspect-ratio",
    aspectRatio,
    "--json",
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveLocalCapabilityAgent.mockResolvedValue({
    cfg: {},
    agentId: "main",
    agentDir: "/tmp/agent",
  });
  mocks.generateImage.mockResolvedValue({
    provider: "openai",
    model: "gpt-image-1.5",
    attempts: [],
    images: [],
    ignoredOverrides: [],
  });
});

it.each([
  ["generate", "16x9"],
  ["generate", "0:5"],
  ["edit", "16/9"],
  ["edit", "-1:1"],
])("rejects malformed image %s --aspect-ratio %s before dispatch", async (action, value) => {
  const run = runImage(action, value);
  await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
  await expect(run).rejects.toThrow("--aspect-ratio must be a W:H ratio");
  expect(mocks.resolveLocalCapabilityAgent).not.toHaveBeenCalled();
  expect(mocks.generateImage).not.toHaveBeenCalled();
});

it("passes a numeric aspect ratio outside the tool list to the image runtime", async () => {
  await runImage("generate", "7:5");

  expect(mocks.generateImage).toHaveBeenCalledWith(expect.objectContaining({ aspectRatio: "7:5" }));
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yf7kAAAAASUVORK5CYII=",
  "base64",
);

it("refuses derived image edit outputs colliding with inputs, allowing explicit replacement", async () => {
  const base = path.join(tempDirs.make("image-"), "portrait");
  const [input, n1, n2] = [`${base}.png`, `${base}-1.png`, `${base}-2.png`];
  await Promise.all([fs.writeFile(input, "orig"), fs.writeFile(n1, "n1"), fs.writeFile(n2, "n2")]);
  await fs.link(input, `${base}-hard.png`);
  // The real bytes determine the destination even when the provider reports JPEG.
  const image = { buffer: png, mimeType: "image/jpeg" };
  mocks.generateImage.mockResolvedValue({ images: [image] });
  const baseArgs = ["image", "edit", "--prompt", "edit", "--json"] as const;
  const edit = (file: string, output: string, extra: string[] = []) =>
    runCapability(...baseArgs, "--file", file, "--output", output, ...extra);
  const refuse = async (file: string, output: string, extra?: string[]) => {
    await expect(edit(file, output, extra)).rejects.toThrow("exit 1");
    expect(mocks.runtime.error.mock.lastCall?.[0]).toContain("Refusing to overwrite input file");
  };
  await refuse(input, `${base}.jpg`);
  await refuse(input, base);
  await refuse(`${base}-hard.png`, `${base}.jpg`);
  if (process.platform !== "win32") {
    await fs.symlink(input, `${base}-link.png`);
    await refuse(`${base}-link.png`, `${base}.jpg`);
  }
  mocks.generateImage.mockResolvedValue({ images: [image, image] });
  await refuse(n1, input, ["--count", "2"]);
  await refuse(n2, input, ["--count", "2"]);
  expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
  expect(await fs.readFile(input, "utf8")).toBe("orig");
  expect(await fs.readFile(n1, "utf8")).toBe("n1");
  expect(await fs.readFile(n2, "utf8")).toBe("n2");
  mocks.generateImage.mockImplementationOnce(async () => {
    const saved = `${base}-saved.png`;
    await fs.writeFile(saved, "edited");
    await fs.rename(saved, n2);
    return { images: [image, image] };
  });
  await refuse(input, `${base}.jpg`, ["--file", n2, "--count", "2"]);
  expect(await fs.readFile(n1, "utf8")).toBe("n1");
  expect(await fs.readFile(n2, "utf8")).toBe("edited");
  expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
  mocks.generateImage.mockResolvedValueOnce({ images: [image] });
  await edit(input, input);
  expect(await fs.readFile(input)).toEqual(image.buffer);
});

it("keeps an input linked into the adjusted image destination during staging", async () => {
  const dir = tempDirs.make("image-late-");
  const input = path.join(dir, "source.png");
  const target = path.join(dir, "result.png");
  await fs.writeFile(input, "original");
  mocks.generateImage.mockResolvedValue({ images: [{ buffer: png, mimeType: "image/png" }] });
  const edit = (output: string) =>
    runCapability(
      "image",
      "edit",
      "--prompt",
      "edit",
      "--file",
      input,
      "--output",
      output,
      "--json",
    );
  const write = fs.writeFile.bind(fs);
  using staged = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, data, options) => {
    await write(file, data, options);
    await fs.link(input, target);
  });
  await expect(edit(path.join(dir, "result.jpg"))).rejects.toThrow("exit 1");
  expect(staged).toHaveBeenCalledOnce();
  expect(await fs.readFile(target, "utf8")).toBe("original");
  expect((await fs.stat(target, { bigint: true })).ino).toBe(
    (await fs.stat(input, { bigint: true })).ino,
  );
  await edit(path.join(dir, "fresh.jpg"));
  expect(await fs.readFile(path.join(dir, "fresh.png"))).toEqual(png);
});

it.each([false, true])("passes image edit options and respects cancellation=%s", async (cancel) => {
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const scope = new AsyncWorkScope();
  mocks.generateImage.mockImplementationOnce(async () => {
    if (cancel) {
      scope.beginClose(new Error("interrupted"));
    }
    return {
      provider: "openai",
      model: "gpt-image-1.5",
      attempts: [],
      images: [{ buffer: png, mimeType: "image/png", fileName: "transparent-edit.png" }],
    };
  });
  const directory = tempDirs.make("capability-image-edit-");
  const inputPath = path.join(directory, "input.png");
  const referencePath = path.join(directory, "reference.gif");
  const outputPath = path.join(directory, "output.png");
  await fs.writeFile(inputPath, png);
  await fs.writeFile(referencePath, gif);
  if (cancel) {
    await fs.writeFile(outputPath, gif);
  }

  const options = {
    count: "3",
    size: "2160x3840",
    "aspect-ratio": "9:16",
    resolution: "4K",
    background: "opaque",
    "timeout-ms": "180000",
    prompt: "make background transparent",
    model: "openai/gpt-image-1.5",
    "output-format": "png",
    "openai-background": "transparent",
    "openai-moderation": "auto",
    quality: "high",
    output: outputPath,
  };
  await scope.track(() =>
    runCapability(
      "image",
      "edit",
      ...[path.relative(process.cwd(), inputPath), referencePath, inputPath].flatMap((file) => [
        "--file",
        file,
      ]),
      ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value]),
      "--json",
    ),
  );
  expect(await fs.readFile(outputPath)).toEqual(cancel ? gif : png);
  if (cancel) {
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    expect(mocks.runtime.error).not.toHaveBeenCalled();
    expect(mocks.generateImage.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    return;
  }

  expect(mocks.generateImage.mock.calls[0]?.[0]).toMatchObject({
    prompt: "make background transparent",
    modelOverride: "openai/gpt-image-1.5",
    outputFormat: "png",
    quality: "high",
    count: 3,
    size: "2160x3840",
    aspectRatio: "9:16",
    resolution: "4K",
    background: "opaque",
    timeoutMs: 180000,
    providerOptions: { openai: { background: "transparent", moderation: "auto" } },
    inputImages: [
      { buffer: png, fileName: "input.png", mimeType: "image/png" },
      { buffer: gif, fileName: "reference.gif", mimeType: "image/gif" },
      { buffer: png, fileName: "input.png", mimeType: "image/png" },
    ],
  });
  expect(mocks.runtime.writeJson.mock.calls[0]?.[0]).toMatchObject({
    outputs: [expect.objectContaining({ path: outputPath, mimeType: "image/png" })],
  });
});
