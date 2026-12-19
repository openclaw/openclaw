import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity, type ExactFileIdentity } from "@openclaw/fs-safe/advanced";
import { detectMime, extensionForMime, normalizeMimeType } from "@openclaw/media-core/mime";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveFilesystemPath } from "../infra/home-dir.js";
import { saveMediaBuffer } from "../media/store.js";
import { publishOutputFileAtomically } from "./output-file.runtime.js";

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
  noClobberDerived?: boolean;
};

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

async function prepareOutputAsset(params: OutputAssetParams) {
  const outputPath = params.outputPath;
  if (!outputPath) {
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

  const target = await resolveOutputAssetTarget({
    outputPath,
    buffer: params.buffer,
    mimeType: params.mimeType,
    originalFilename: params.originalFilename,
    outputIndex: params.outputIndex,
    outputCount: params.outputCount,
  });
  // An editor can replace the input during generation. Protect the selected path
  // and its resolved target as well as any hard links to the original bytes.
  const adjustedEdit = target.filePath !== target.resolvedOutput && params.protectedInputs?.length;
  if (adjustedEdit && params.protectedInputs) {
    const existing = await fs.stat(target.filePath, { bigint: true }).catch(ignoreMissingPath);
    const realPath = existing ? await fs.realpath(target.filePath) : target.filePath;
    if (
      params.protectedInputs.some(
        (input) =>
          target.filePath === input.path ||
          realPath === input.realPath ||
          (existing && sameFileIdentity(existing, input.exactIdentity)),
      )
    ) {
      throw new Error(
        `Refusing to overwrite input file "${target.filePath}" after adjusting --output "${target.resolvedOutput}". Choose a different --output name.`,
      );
    }
  }
  return async () => {
    await publishOutputAssetFile({
      outputPath,
      filePath: target.filePath,
      // An input alias can appear after preflight, while the output is staged.
      noClobber: Boolean(adjustedEdit || (params.noClobberDerived && target.isDerivedTarget)),
      writeTemp: async (tempPath) => {
        await fs.writeFile(tempPath, params.buffer, { flag: "wx" });
      },
    });
    return {
      path: target.filePath,
      mimeType: target.mimeType,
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
