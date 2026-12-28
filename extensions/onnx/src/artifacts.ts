import { createHash, randomUUID } from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  readFileWindowFully,
  root as fsRoot,
  sha256File,
} from "openclaw/plugin-sdk/file-access-runtime";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getEmbeddingModel, type ModelFile, type ModelPreset } from "./catalog.js";
import { OnnxWorkerError } from "./protocol.js";

const ExportSchema = Type.Object(
  {
    modelId: Type.String(),
    sourceRevision: Type.String({ pattern: "^[a-f0-9]{40}$" }),
    files: Type.Array(
      Type.Object(
        {
          name: Type.Union([
            Type.Literal("model.onnx"),
            Type.Literal("tokenizer.json"),
            Type.Literal("tokenizer_config.json"),
            Type.Literal("config.json"),
            Type.Literal("special_tokens_map.json"),
          ]),
          size: Type.Integer({ minimum: 1, maximum: 1_500_000_000 }),
          sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
        },
        { additionalProperties: false },
      ),
      { minItems: 2, maxItems: 5 },
    ),
  },
  { additionalProperties: false },
);

async function withModelFile<T>(
  file: string,
  maxBytes: number,
  consume: (handle: FileHandle, size: number) => Promise<T>,
): Promise<T> {
  let handle;
  try {
    handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) {
      throw new OnnxWorkerError("model-integrity");
    }
    return await consume(handle, stat.size);
  } catch (error) {
    if (error instanceof OnnxWorkerError) {
      throw error;
    }
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    throw new OnnxWorkerError(
      code === "too-large" ? "model-integrity" : "model-missing",
      code === "EACCES" || code === "EPERM" ? code : undefined,
    );
  } finally {
    await handle?.close();
  }
}

async function readBounded(file: string, maxBytes: number): Promise<Buffer> {
  return await withModelFile(file, maxBytes, async (handle, size) => {
    const data = Buffer.alloc(size);
    if ((await readFileWindowFully(handle, data, 0)) !== data.length) {
      throw new OnnxWorkerError("model-integrity");
    }
    return data;
  });
}

export async function resolveModelFiles(root: string, model: ModelPreset): Promise<ModelFile[]> {
  if (model.source.kind === "hub") {
    return model.source.files;
  }
  let value: unknown;
  try {
    value = JSON.parse(
      (await readBounded(path.join(root, model.id, "model.json"), 32768)).toString("utf8"),
    );
  } catch (error) {
    if (error instanceof OnnxWorkerError) {
      throw error;
    }
    throw new OnnxWorkerError("model-integrity");
  }
  if (
    !Value.Check(ExportSchema, value) ||
    value.modelId !== model.id ||
    value.sourceRevision !== model.source.revision
  ) {
    throw new OnnxWorkerError("model-integrity");
  }
  const names = value.files.map((file) => file.name);
  if (
    new Set(names).size !== names.length ||
    !names.includes("model.onnx") ||
    !names.includes("tokenizer.json")
  ) {
    throw new OnnxWorkerError("model-integrity");
  }
  return value.files.map((file) => ({ name: file.name, bytes: file.size, sha256: file.sha256 }));
}

function modelArtifactByteLimit(file: ModelFile): number {
  const limit = file.name === "model.onnx" ? 1_500_000_000 : 16_777_216;
  if (file.bytes > limit && !getEmbeddingModel().source.files.includes(file)) {
    throw new OnnxWorkerError("model-integrity");
  }
  return file.bytes;
}

export async function readModelArtifact(
  root: string,
  model: Pick<ModelPreset, "id">,
  file: ModelFile,
): Promise<Buffer> {
  const data = await readBounded(
    path.join(root, model.id, file.name),
    modelArtifactByteLimit(file),
  );
  if (
    data.length !== file.bytes ||
    createHash("sha256").update(data).digest("hex") !== file.sha256
  ) {
    throw new OnnxWorkerError("model-integrity");
  }
  return data;
}

async function verifyModelArtifact(
  root: string,
  model: Pick<ModelPreset, "id" | "source">,
  file: ModelFile,
): Promise<void> {
  const maxBytes = modelArtifactByteLimit(file);
  await withModelFile(path.join(root, model.id, file.name), maxBytes, async (handle, size) => {
    if (size !== file.bytes) {
      throw new OnnxWorkerError("model-integrity");
    }
    const hash = await sha256File(handle, { maxBytes });
    if (hash.bytes !== file.bytes || hash.digest !== file.sha256) {
      throw new OnnxWorkerError("model-integrity");
    }
  });
}

export async function verifyModel(root: string, model: ModelPreset): Promise<void> {
  for (const file of await resolveModelFiles(root, model)) {
    await verifyModelArtifact(root, model, file);
  }
}

export async function downloadModel(
  root: string,
  model: Pick<ModelPreset, "id" | "source">,
  signal: AbortSignal,
): Promise<void> {
  if (model.source.kind !== "hub") {
    throw new Error(
      `${model.id} requires a local export. Run the plugin's export-gliclass-instruct.mjs helper with Node.js.`,
    );
  }
  const destination = path.join(root, model.id);
  await fs.mkdir(destination, { recursive: true });
  const directory = await fsRoot(destination);
  for (const file of model.source.files) {
    signal.throwIfAborted();
    const target = path.join(destination, file.name);
    const existing = await fs.lstat(target).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    });
    if (existing) {
      await verifyModelArtifact(root, model, file);
      continue;
    }
    const temp = `.${file.name}.${randomUUID()}.partial`;
    const url = `https://huggingface.co/${model.source.repository}/resolve/${model.source.revision}/${file.path}`;
    async function* downloadChunks() {
      const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
      const guarded = await fetchWithSsrFGuard({
        url,
        requireHttps: true,
        maxRedirects: 5,
        signal,
      });
      try {
        if (!guarded.response.ok || !guarded.response.body) {
          throw new Error(`Model download failed: HTTP ${guarded.response.status}.`);
        }
        const hash = createHash("sha256");
        let size = 0;
        signal.throwIfAborted();
        for await (const chunk of guarded.response.body) {
          size += chunk.byteLength;
          if (size > file.bytes) {
            throw new Error("Model download exceeds its pinned size.");
          }
          hash.update(chunk);
          yield chunk;
        }
        if (size !== file.bytes || hash.digest("hex") !== file.sha256) {
          throw new Error("Model download failed its pinned integrity check.");
        }
      } finally {
        try {
          await guarded.response.body?.cancel();
        } finally {
          await guarded.release();
        }
      }
    }
    await directory.create(`./${temp}`, downloadChunks(), {
      mode: 0o600 & ~process.umask(),
      durable: false,
      mkdir: false,
      maxBytes: file.bytes,
      signal,
    });
    try {
      signal.throwIfAborted();
      try {
        await fs.link(path.join(directory.rootReal, temp), target);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
        await verifyModelArtifact(root, model, file);
      }
    } finally {
      await directory.remove(`./${temp}`, { force: true });
    }
  }
}

export async function downloadEmbeddingModel(root: string, signal: AbortSignal): Promise<void> {
  try {
    await downloadModel(root, getEmbeddingModel(), signal);
  } catch (error) {
    signal.throwIfAborted();
    const code =
      error instanceof OnnxWorkerError
        ? error.accessCode
        : error instanceof Error && "code" in error
          ? error.code
          : undefined;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      throw new OnnxWorkerError("permission");
    }
    throw error instanceof OnnxWorkerError ? error : new OnnxWorkerError("download");
  }
}
