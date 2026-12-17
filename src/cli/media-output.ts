import fs from "node:fs/promises";
import path from "node:path";
import { detectMime, extensionForMime, normalizeMimeType } from "@openclaw/media-core/mime";
import { resolveFilesystemPath } from "../infra/home-dir.js";
import { saveMediaBuffer } from "../media/store.js";
import { publishOutputFileAtomically } from "./output-file.runtime.js";

export { publishOutputFileAtomically };

export async function resolveOutputAssetTarget(params: {
  outputPath: string;
  buffer?: Buffer;
  mimeType?: string;
  originalFilename?: string;
  outputIndex: number;
  outputCount: number;
}): Promise<{
  resolvedOutput: string;
  filePath: string;
  mimeType: string | undefined;
  isDerivedTarget: boolean;
}> {
  const resolvedOutput = resolveFilesystemPath(params.outputPath);
  const parsed = path.parse(resolvedOutput);
  const detectedMime = params.buffer
    ? ((await detectMime({
        buffer: params.buffer,
        headerMime: params.mimeType,
      })) ?? params.mimeType)
    : params.mimeType;
  const requestedMime = normalizeMimeType(await detectMime({ filePath: resolvedOutput }));
  const detectedNormalized = normalizeMimeType(detectedMime);
  const canonicalDetectedExt = extensionForMime(detectedNormalized);
  const fallbackExt = parsed.ext || path.extname(params.originalFilename ?? "") || "";
  const ext =
    parsed.ext && requestedMime === detectedNormalized
      ? parsed.ext
      : (canonicalDetectedExt ?? fallbackExt);
  const filePath =
    params.outputCount <= 1
      ? path.join(parsed.dir, `${parsed.name}${ext}`)
      : path.join(parsed.dir, `${parsed.name}-${String(params.outputIndex + 1)}${ext}`);
  return {
    resolvedOutput,
    filePath,
    mimeType: detectedNormalized ?? params.mimeType,
    isDerivedTarget: params.outputCount > 1 || (Boolean(parsed.ext) && filePath !== resolvedOutput),
  };
}

export async function publishOutputAssetFile<T>(params: {
  outputPath: string;
  filePath: string;
  noClobber: boolean;
  writeTemp: (tempPath: string) => Promise<T>;
}): Promise<T> {
  const existingDerivedError = () =>
    new Error(
      `Refusing to overwrite existing file at derived output path ${params.filePath} (requested --output ${params.outputPath}).`,
    );
  if (
    params.noClobber &&
    (await fs
      .lstat(params.filePath)
      .then(() => true)
      .catch(() => false))
  ) {
    throw existingDerivedError();
  }
  try {
    return await publishOutputFileAtomically({
      filePath: params.filePath,
      noClobber: params.noClobber,
      writeTemp: params.writeTemp,
    });
  } catch (error) {
    if (
      params.noClobber &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      throw existingDerivedError();
    }
    throw error;
  }
}

export async function writeOutputAsset(params: {
  buffer: Buffer;
  mimeType?: string;
  originalFilename?: string;
  outputPath?: string;
  outputIndex: number;
  outputCount: number;
  subdir: string;
  noClobberDerived?: boolean;
}) {
  if (!params.outputPath) {
    const saved = await saveMediaBuffer(
      params.buffer,
      params.mimeType,
      params.subdir,
      Number.MAX_SAFE_INTEGER,
      params.originalFilename,
    );
    return { path: saved.path, mimeType: saved.contentType, size: saved.size };
  }

  const target = await resolveOutputAssetTarget({
    outputPath: params.outputPath,
    buffer: params.buffer,
    mimeType: params.mimeType,
    originalFilename: params.originalFilename,
    outputIndex: params.outputIndex,
    outputCount: params.outputCount,
  });
  await publishOutputAssetFile({
    outputPath: params.outputPath,
    filePath: target.filePath,
    noClobber: Boolean(params.noClobberDerived && target.isDerivedTarget),
    writeTemp: async (tempPath) => {
      await fs.writeFile(tempPath, params.buffer, { flag: "wx" });
    },
  });
  return {
    path: target.filePath,
    mimeType: target.mimeType,
    size: params.buffer.byteLength,
  };
}
