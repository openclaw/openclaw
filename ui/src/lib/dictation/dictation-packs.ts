import manifest from "../../../../apps/shared/OpenClawKit/Sources/OpenClawKit/Resources/dictation-packs.json" with { type: "json" };
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { getLocale } from "../reactive/i18n.ts";
import { listen } from "../reactive/listener.ts";
import {
  DICTATION_STORAGE,
  type DictationFile,
  type DictationModel,
  type DictationPackFailure,
  type DictationWorkerReply,
  type DictationWorkerRequest,
} from "./dictation-protocol.ts";

type PackId = keyof typeof manifest.packs;
type PackDownload = { percent: number; done: Promise<boolean>; stop: () => void };

const languages: Partial<Record<string, { pack: string; code: string }>> = manifest.languages;
const voiceDetector = modelFile(manifest.voiceDetector);
const engine: DictationFile = manifest.engine.wasm;

function modelFile(file: { file: string; bytes: number; sha256: string }): DictationFile {
  return { url: manifest.modelBaseUrl + file.file, bytes: file.bytes, sha256: file.sha256 };
}

function isPackId(id: string): id is PackId {
  return Object.hasOwn(manifest.packs, id);
}

const packIds = Object.keys(manifest.packs).filter(isPackId);
const packFiles = (id: PackId) => [modelFile(manifest.packs[id]), voiceDetector, engine];
const megabytes = (bytes: number) => String(Math.round(bytes / 1_000_000));

export function dictationLanguage() {
  const { language, script, region } = new Intl.Locale(navigator.language);
  const tag = [script && `${language}-${script}`, region && `${language}-${region}`, language].find(
    (candidate) => candidate && languages[candidate],
  );
  const covered = tag ? languages[tag] : undefined;
  return {
    name: languageName(tag ?? language),
    pack: covered && isPackId(covered.pack) ? covered.pack : undefined,
    code: covered?.code ?? language,
  };
}

function languageName(tag: string): string {
  return new Intl.DisplayNames([getLocale()], { type: "language" }).of(tag) ?? tag;
}

export function dictationPackLanguages(id: PackId): string {
  return new Intl.ListFormat(getLocale(), { type: "unit", style: "short" }).format(
    id.split("-").map(languageName),
  );
}

export function openDictationWorker(onReply: (reply: DictationWorkerReply) => void) {
  const worker = new Worker(new URL("./dictation-engine.worker.ts", import.meta.url), {
    type: "module",
  });
  const failed = () => onReply({ type: "failed", reason: "stopped" });
  listen(worker, "message", ({ data }: MessageEvent<DictationWorkerReply>) => onReply(data));
  listen(worker, "messageerror", failed);
  listen(worker, "error", failed);
  return {
    send: (request: DictationWorkerRequest, transfer: Transferable[] = []) =>
      worker.postMessage(request, transfer),
    close: () => worker.terminate(),
  };
}

class DictationPacks extends EventTarget {
  private stored: ReadonlySet<string> = new Set();
  private unreadable = false;
  private readonly downloads = new Map<PackId, PackDownload>();
  private readonly failures = new Map<PackId, DictationPackFailure>();

  get supported(): boolean {
    return (
      globalThis.isSecureContext &&
      "getDirectory" in (navigator.storage ?? {}) &&
      "locks" in navigator &&
      typeof Worker === "function" &&
      typeof DecompressionStream === "function"
    );
  }

  subscribe(listener: () => void) {
    return listen(this, "change", listener);
  }

  percent(id: PackId): number | undefined {
    return this.downloads.get(id)?.percent;
  }

  failure(id: PackId): DictationPackFailure | undefined {
    return this.failures.get(id);
  }

  interrupted(id: PackId): boolean {
    const { sha256 } = manifest.packs[id];
    return this.stored.has(`${sha256}.part`) || this.stored.has(`${sha256}.ready`);
  }

  downloaded(): PackId[] {
    return packIds.filter((id) => packFiles(id).every((file) => this.has(file)));
  }

  size(id: PackId): string {
    const missing = packFiles(id).filter((file) => !this.has(file));
    return megabytes(
      missing.length
        ? missing.reduce((total, file) => total + file.bytes, 0)
        : manifest.packs[id].bytes,
    );
  }

  async model(language: { pack?: PackId; code: string }): Promise<DictationModel | undefined> {
    const { pack, code } = language;
    if (!pack || !this.supported) {
      return undefined;
    }
    await this.refresh();
    if (this.unreadable) {
      throw new Error("Voice pack storage is unavailable");
    }
    return this.downloaded().includes(pack)
      ? {
          pack: modelFile(manifest.packs[pack]),
          voiceDetector,
          engine,
          code,
          vocabulary: manifest.vocabulary,
        }
      : undefined;
  }

  async refresh(): Promise<void> {
    const stored = new Set<string>();
    let unreadable = false;
    try {
      const root = await navigator.storage.getDirectory();
      for await (const name of (await root.getDirectoryHandle(DICTATION_STORAGE)).keys()) {
        stored.add(name);
      }
    } catch (error) {
      stored.clear();
      unreadable = !(error instanceof DOMException && error.name === "NotFoundError");
    }
    this.stored = stored;
    this.unreadable = unreadable;
    this.notify();
  }

  consent(id: PackId, value: "accepted" | "declined"): void {
    const packs = loadSettings().dictationPacks;
    if (packs?.[id] !== value) {
      patchSettings({ dictationPacks: { ...packs, [id]: value } });
    }
  }

  download(id: PackId): Promise<boolean> {
    const running = this.downloads.get(id);
    if (running) {
      return running.done;
    }
    this.consent(id, "accepted");
    this.failures.delete(id);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const settle = async (ready: boolean) => {
      worker.close();
      await this.refresh();
      this.downloads.delete(id);
      this.notify();
      resolve(ready);
    };
    const worker = openDictationWorker((reply) => {
      if (reply.type === "progress") {
        download.percent = reply.percent;
        this.notify();
        return;
      }
      if (reply.type === "failed") {
        this.failures.set(id, reply.reason);
      }
      void settle(reply.type === "done");
    });
    const download: PackDownload = { percent: 0, done: promise, stop: () => void settle(false) };
    this.downloads.set(id, download);
    worker.send({ type: "download", files: packFiles(id) });
    this.notify();
    return promise;
  }

  async remove(id: PackId): Promise<void> {
    const running = this.downloads.get(id);
    running?.stop();
    await running?.done;
    this.consent(id, "declined");
    this.failures.delete(id);
    const kept = new Set(
      this.downloaded()
        .filter((pack) => pack !== id)
        .flatMap(packFiles)
        .map((file) => file.sha256),
    );
    const removed = packFiles(id).filter((file) => !kept.has(file.sha256));
    await navigator.locks.request(DICTATION_STORAGE, async () => {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(DICTATION_STORAGE, { create: true });
      for (const { sha256 } of removed) {
        for (const name of [`${sha256}.ready`, sha256, `${sha256}.part`]) {
          await directory.removeEntry(name).catch((error: unknown) => {
            if (!(error instanceof DOMException && error.name === "NotFoundError")) {
              throw error;
            }
          });
        }
      }
    });
    await this.refresh();
  }

  private has(file: DictationFile): boolean {
    return this.stored.has(`${file.sha256}.ready`);
  }

  private notify(): void {
    this.dispatchEvent(new Event("change"));
  }
}

export const dictationPacks = new DictationPacks();
