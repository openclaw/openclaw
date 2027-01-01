import { listen } from "../reactive/listener.ts";
import {
  DICTATION_STORAGE,
  type DictationFile,
  type DictationModel,
  type DictationWorkerReply,
  type DictationWorkerRequest,
} from "./dictation-protocol.ts";

type Bytes = Uint8Array<ArrayBuffer>;
type StoredFile = {
  getSize(): number;
  truncate(size: number): void;
  read(target: Bytes, options: { at: number }): number;
  write(source: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
};
type Word = { text: string; join?: boolean };
type EngineEvent =
  | { type: "commit"; words: Word[] }
  | { type: "partial"; open: Word[]; tail: Word[] }
  | { type: "eou" };
type Engine = {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(pointer: number, size: number): void;
  tinyasr_clock(): number;
  tinyasr_load(
    pack: number,
    packSize: number,
    voiceDetector: number,
    voiceDetectorSize: number,
    error: number,
    errorSize: number,
  ): number;
  tinyasr_session_new(
    models: number,
    language: number,
    clock: number,
    beam: number,
    lowCpu: number,
    error: number,
    errorSize: number,
  ): number;
  tinyasr_session_set_context(
    session: number,
    title: number,
    description: number,
    caption: number,
    score: number,
  ): void;
  tinyasr_session_push(session: number, samples: number, count: number): number;
  tinyasr_session_finish(session: number): number;
};

const post = (reply: DictationWorkerReply) => globalThis.postMessage(reply, { transfer: [] });
let recognizer: Promise<Awaited<ReturnType<typeof load>>> | undefined;

async function openDirectory() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DICTATION_STORAGE, { create: true });
}

async function openFile(directory: FileSystemDirectoryHandle, name: string): Promise<StoredFile> {
  // SAFETY: Dedicated workers expose sync access handles; the DOM library omits worker-only methods.
  const file = (await directory.getFileHandle(name, { create: true })) as FileSystemFileHandle & {
    createSyncAccessHandle(): Promise<StoredFile>;
  };
  return file.createSyncAccessHandle();
}

async function isStored(directory: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  return directory.getFileHandle(name).then(
    () => true,
    () => false,
  );
}

function append(file: StoredFile, chunk: Uint8Array, at: number): number {
  if (file.write(chunk, { at }) !== chunk.byteLength) {
    throw new DOMException("Voice pack storage is full", "QuotaExceededError");
  }
  return at + chunk.byteLength;
}

async function download(files: DictationFile[]): Promise<void> {
  const directory = await openDirectory();
  const missing: DictationFile[] = [];
  for (const file of files) {
    if (!(await isStored(directory, `${file.sha256}.ready`))) {
      missing.push(file);
    }
  }
  const total = missing.reduce((sum, file) => sum + file.bytes, 0);
  const { quota, usage } = await navigator.storage.estimate();
  if (quota !== undefined && usage !== undefined && quota - usage < total * 2) {
    throw new DOMException("Voice pack storage is full", "QuotaExceededError");
  }
  let complete = 0;
  let percent = -1;
  for (const file of missing) {
    await install(directory, file, (received) => {
      const next = Math.floor(((complete + received) * 100) / total);
      if (next !== percent) {
        percent = next;
        post({ type: "progress", percent });
      }
    });
    complete += file.bytes;
  }
}

async function install(
  directory: FileSystemDirectoryHandle,
  file: DictationFile,
  onProgress: (received: number) => void,
): Promise<void> {
  const packed = new Uint8Array(file.bytes);
  const partial = await openFile(directory, `${file.sha256}.part`);
  try {
    let received = partial.getSize();
    onProgress(received);
    if (received < file.bytes) {
      const response = await fetch(file.url, {
        cache: "no-store",
        credentials: "omit",
        headers: received ? { Range: `bytes=${received}-` } : {},
      });
      if (!response.ok || !response.body) {
        throw new Error("Voice pack unavailable");
      }
      if (response.status !== 206) {
        partial.truncate(0);
        received = 0;
      }
      for (const reader = response.body.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (received + value.byteLength > file.bytes) {
          await reader.cancel();
          partial.truncate(0);
          throw new Error("Voice pack is larger than expected");
        }
        received = append(partial, value, received);
        onProgress(received);
      }
      partial.flush();
    }
    if (received < file.bytes) {
      throw new Error("Voice pack download ended early");
    }
    partial.read(packed, { at: 0 });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", packed));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (received !== file.bytes || sha256 !== file.sha256) {
      partial.truncate(0);
      throw new Error("Voice pack does not match its checksum");
    }
  } finally {
    partial.close();
  }
  const stored = await openFile(directory, file.sha256);
  try {
    stored.truncate(0);
    const source = new Blob([packed]).stream();
    const reader = (
      file.url.endsWith(".gz") ? source.pipeThrough(new DecompressionStream("gzip")) : source
    ).getReader();
    for (let size = 0; ;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size = append(stored, value, size);
    }
    stored.flush();
  } finally {
    stored.close();
  }
  await directory.getFileHandle(`${file.sha256}.ready`, { create: true });
  await directory.removeEntry(`${file.sha256}.part`);
}

function joinWords(words: Word[]): string {
  return words.reduce(
    (text, word) => (text && !word.join ? `${text} ${word.text}` : text + word.text),
    "",
  );
}

const encodeText = (text: string) => new TextEncoder().encode(`${text}\0`);

async function load(model: DictationModel) {
  const directory = await openDirectory();
  const read = async ({ sha256 }: DictationFile) =>
    new Uint8Array(await (await (await directory.getFileHandle(sha256)).getFile()).arrayBuffer());
  const { instance } = await WebAssembly.instantiate(await read(model.engine), {
    env: { now: () => performance.now() / 1000 },
  });
  // SAFETY: The checksum pins this module to the TinyASR build with these exports.
  const engine = instance.exports as unknown as Engine;
  const readText = (pointer: number) => {
    const memory = new Uint8Array(engine.memory.buffer);
    return new TextDecoder().decode(memory.subarray(pointer, memory.indexOf(0, pointer)));
  };
  const pass = <T>(source: Bytes, use: (pointer: number) => T): T => {
    const pointer = engine.tinyasr_alloc(source.byteLength);
    new Uint8Array(engine.memory.buffer).set(source, pointer);
    try {
      return use(pointer);
    } finally {
      engine.tinyasr_dealloc(pointer, source.byteLength);
    }
  };
  const create = (use: (error: number, size: number) => number) =>
    pass(new Uint8Array(512), (error) => {
      const pointer = use(error, 512);
      if (!pointer) {
        throw new Error(readText(error));
      }
      return pointer;
    });
  const voiceDetector = await read(model.voiceDetector);
  const pack = await read(model.pack);
  const models = create((error, size) =>
    pass(pack, (packPointer) =>
      pass(voiceDetector, (detectorPointer) =>
        engine.tinyasr_load(
          packPointer,
          pack.byteLength,
          detectorPointer,
          voiceDetector.byteLength,
          error,
          size,
        ),
      ),
    ),
  );
  const session = create((error, size) =>
    pass(encodeText(model.code), (language) =>
      engine.tinyasr_session_new(models, language, engine.tinyasr_clock(), 0, 1, error, size),
    ),
  );
  pass(encodeText(model.vocabulary), (vocabulary) =>
    engine.tinyasr_session_set_context(session, 0, vocabulary, 0, 0),
  );
  const committed: Word[] = [];
  let open: Word[] = [];
  let published = "";
  const publish = (pointer: number, final = false) => {
    // SAFETY: The checksum pins the engine whose C API documents this event list.
    for (const event of JSON.parse(readText(pointer)) as EngineEvent[]) {
      if (event.type === "commit") {
        committed.push(...event.words);
        open = [];
      } else if (event.type === "partial") {
        const words = [...event.open, ...event.tail];
        open = words.length ? words : open;
      }
    }
    const spoken = joinWords([...committed, ...open]);
    const text = final ? spoken.replace(/\.\.\.$/u, "") : spoken;
    if (text !== published) {
      published = text;
      post({ type: "transcript", text });
    }
  };
  return {
    push: (samples: Float32Array<ArrayBuffer>) =>
      publish(
        pass(new Uint8Array(samples.buffer), (pointer) =>
          engine.tinyasr_session_push(session, pointer, samples.length),
        ),
      ),
    finish: () => publish(engine.tinyasr_session_finish(session), true),
  };
}

async function handle(request: DictationWorkerRequest): Promise<void> {
  if (request.type === "download") {
    await navigator.locks.request(DICTATION_STORAGE, () => download(request.files));
    post({ type: "done" });
  } else if (request.type === "load") {
    recognizer = load(request.model);
    await recognizer;
    post({ type: "ready" });
  } else if (request.type === "audio") {
    (await recognizer)?.push(request.samples);
  } else {
    (await recognizer)?.finish();
    post({ type: "done" });
  }
}

listen(globalThis, "message", ({ data }: MessageEvent<DictationWorkerRequest>) => {
  void handle(data).catch((error: unknown) =>
    post({
      type: "failed",
      reason:
        error instanceof DOMException && error.name === "QuotaExceededError"
          ? "storage"
          : "stopped",
    }),
  );
});
