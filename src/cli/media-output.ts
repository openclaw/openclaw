import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity, type ExactFileIdentity } from "@openclaw/fs-safe/advanced";
import { detectMime, extensionForMime, normalizeMimeType } from "@openclaw/media-core/mime";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveFilesystemPath } from "../infra/home-dir.js";
import { saveMediaBuffer } from "../media/store.js";
import { publishOutputFileAtomically } from "./output-file.runtime.js";

export { publishOutputFileAtomically };

export type MediaInputFile = {
  path: string;
  realPath: string;
  exactIdentity: ExactFileIdentity;
};

type OutputAssetParams = {
  protectedInputs?: readonly MediaInputFile[];
  buffer: Buffer;
  mimeType?: string;
  originalFilename?: string;
  outputPath?: string;
  outputIndex: number;
  outputCount: number;
  subdir: string;
};

async function prepareOutputAsset(params: OutputAssetParams) {
  if (!params.outputPath) {
    return async () => {
      const saved = await saveMediaBuffer(
        params.buffer,
        params.mimeType,
        params.subdir,
        Number.MAX_SAFE_INTEGER,
        params.originalFilename,
      );
      return { path: saved.path, mimeType: saved.contentType, size: saved.size };
    };
  }

  const resolvedOutput = resolveFilesystemPath(params.outputPath);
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
  // An editor can replace the input during generation. Protect the selected path
  // and its resolved target as well as any hard links to the original bytes.
  if (filePath !== resolvedOutput && params.protectedInputs?.length) {
    const existing = await fs.stat(filePath, { bigint: true }).catch(ignoreMissingPath);
    const realPath = existing ? await fs.realpath(filePath) : filePath;
    if (
      params.protectedInputs.some(
        (input) =>
          filePath === input.path ||
          realPath === input.realPath ||
          (existing && sameFileIdentity(existing, input.exactIdentity)),
      )
    ) {
      throw new Error(
        `Refusing to overwrite input file "${filePath}" after adjusting --output "${resolvedOutput}". Choose a different --output name.`,
      );
    }
  }
  return async () => {
    await publishOutputFileAtomically({
      filePath,
      writeTemp: async (tempPath) => {
        await fs.writeFile(tempPath, params.buffer, { flag: "wx" });
      },
    });
    return {
      path: filePath,
      mimeType: detectedNormalized ?? params.mimeType,
      size: params.buffer.byteLength,
    };
  };
}

export async function writeOutputAsset(params: OutputAssetParams) {
  const write = await prepareOutputAsset(params);
  return write();
}

export async function writeOutputAssets(items: readonly OutputAssetParams[]) {
  // Check the whole batch first so a later collision leaves earlier outputs untouched.
  const writes = await Promise.all(items.map(prepareOutputAsset));
  return Promise.all(writes.map((write) => write()));
}
