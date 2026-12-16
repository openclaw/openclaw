import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity, type FileIdentityStat } from "@openclaw/fs-safe/advanced";
import { detectMime, extensionForMime, normalizeMimeType } from "@openclaw/media-core/mime";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveFilesystemPath } from "../infra/home-dir.js";
import { saveMediaBuffer } from "../media/store.js";
import { publishOutputFileAtomically } from "./output-file.runtime.js";

export { publishOutputFileAtomically };

type OutputAssetParams = {
  protectedInputs?: readonly FileIdentityStat[];
  buffer: Buffer;
  mimeType?: string;
  originalFilename?: string;
  outputPath?: string;
  outputIndex: number;
  outputCount: number;
  subdir: string;
};

export async function writeOutputAsset(params: OutputAssetParams) {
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
  const target = await resolveOutputTarget(params, params.outputPath);
  return await publishOutputTarget(params, target.filePath, target.mimeType);
}

async function resolveOutputTarget(params: OutputAssetParams, outputPath: string) {
  const resolvedOutput = resolveFilesystemPath(outputPath);
  const parsed = path.parse(resolvedOutput);
  const detectedMime =
    (await detectMime({
      buffer: params.buffer,
      headerMime: params.mimeType,
    })) ?? params.mimeType;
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
  // Allow explicit in-place replacement; refuse derived paths matching any input file's identity.
  if (filePath !== resolvedOutput && params.protectedInputs?.length) {
    const existing = await fs.stat(filePath, { bigint: true }).catch(ignoreMissingPath);
    if (existing && params.protectedInputs.some((input) => sameFileIdentity(existing, input))) {
      throw new Error(
        `Refusing to overwrite input file "${filePath}" after adjusting --output "${resolvedOutput}".`,
      );
    }
  }
  return { filePath, mimeType: detectedNormalized ?? params.mimeType };
}

async function publishOutputTarget(params: OutputAssetParams, filePath: string, mimeType?: string) {
  await publishOutputFileAtomically({
    filePath,
    writeTemp: async (tempPath) => {
      await fs.writeFile(tempPath, params.buffer, { flag: "wx" });
    },
  });
  return {
    path: filePath,
    mimeType,
    size: params.buffer.byteLength,
  };
}

export async function writeOutputAssets(items: readonly OutputAssetParams[]) {
  // Preflight all derived targets before writing so a collision leaves sibling outputs untouched.
  const targets = await Promise.all(
    items.map(async (item) =>
      item.outputPath ? await resolveOutputTarget(item, item.outputPath) : undefined,
    ),
  );
  return await Promise.all(
    items.map((item, i) => {
      const target = targets[i];
      return target
        ? publishOutputTarget(item, target.filePath, target.mimeType)
        : writeOutputAsset(item);
    }),
  );
}
