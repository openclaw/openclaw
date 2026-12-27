import { randomUUID } from "node:crypto";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  normalizeTuiImageMimeType,
  selectPreferredImageMimeType,
  TUI_IMAGE_ATTACH_MAX_BYTES,
  type SupportedTuiImageMimeType,
} from "./tui-image-attachments.js";

const DECRQM_MODE_5522 = "\u001b[?5522$p";
const DECSET_MODE_5522 = "\u001b[?5522h";
const DECRST_MODE_5522 = "\u001b[?5522l";
const DECRPM_MODE_5522_REGEX = /^\[\?5522;(\d+)\$y$/u;
const OSC_5522_PREFIX = "\u001b]5522;";
const OSC_ST = "\u001b\\";
const PASTE_EVENT_NAME_B64 = Buffer.from("Paste event", "utf8").toString("base64");
const CLIENT_NAME_B64 = Buffer.from("openclaw", "utf8").toString("base64");
const MIME_LIST_PAYLOAD_B64 = Buffer.from(".", "utf8").toString("base64");

export type Osc5522ImageReadResult =
  | { ok: true; bytes: Buffer; mimeType: SupportedTuiImageMimeType }
  | {
      ok: false;
      reason: "no-image" | "denied" | "unsupported" | "busy" | "too-large" | "timeout";
    };

type ParsedOsc5522Packet = {
  type?: string;
  status?: string;
  id?: string;
  loc?: string;
  pw?: string;
  mimeRaw?: string;
  mime?: string;
  payload: string;
};

type ActiveReadState = {
  id: string;
  maxBytes: number;
  receivedOk: boolean;
  exceededLimit: boolean;
  chunksByMime: Map<string, Buffer[]>;
  totalBytes: number;
  timer: ReturnType<typeof setTimeout>;
  dataTimeoutMs: number;
  resolve: (result: InternalReadResult) => void;
};

type InternalReadResult =
  | { ok: true; chunksByMime: Map<string, Buffer> }
  | { ok: false; reason: "denied" | "unsupported" | "busy" | "too-large" | "timeout" };

type UnsolicitedPasteState<TPasteTarget = undefined> = {
  loc?: string;
  pw?: string;
  chunks: Buffer[];
  totalBytes: number;
  target?: TPasteTarget;
};

type QueuedUnsolicitedPaste<TPasteTarget = undefined> = {
  mimeListText: string;
  loc: string | undefined;
  pwB64: string | undefined;
  target: TPasteTarget | undefined;
  resolve: () => void;
};

const MAX_QUEUED_UNSOLICITED_PASTES = 16;

function decodeBase64Utf8(raw: string): string | undefined {
  if (!raw) {
    return "";
  }
  try {
    return Buffer.from(raw, "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

export function sanitizeBracketedPasteText(text: string): string {
  return text.replaceAll("\u001b[200~", "").replaceAll("\u001b[201~", "");
}

function estimateDecodedBase64Bytes(raw: string): number {
  if (!raw) {
    return 0;
  }
  const padding = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((raw.length * 3) / 4) - padding);
}

function decodeBase64Bytes(raw: string): Buffer | undefined {
  if (!raw) {
    return Buffer.alloc(0);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(raw)) {
    return undefined;
  }
  return Buffer.from(raw, "base64");
}

function parseOsc5522Packet(sequence: string): ParsedOsc5522Packet | undefined {
  if (!sequence.startsWith(OSC_5522_PREFIX)) {
    return undefined;
  }
  let body: string;
  if (sequence.endsWith(OSC_ST)) {
    body = sequence.slice(OSC_5522_PREFIX.length, -OSC_ST.length);
  } else if (sequence.endsWith("\u0007")) {
    body = sequence.slice(OSC_5522_PREFIX.length, -1);
  } else {
    return undefined;
  }
  const semiIndex = body.indexOf(";");
  const metadataPart = semiIndex === -1 ? body : body.slice(0, semiIndex);
  const payload = semiIndex === -1 ? "" : body.slice(semiIndex + 1);
  const packet: ParsedOsc5522Packet = { payload };

  for (const part of metadataPart.split(":")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = part.slice(0, eqIndex);
    const value = part.slice(eqIndex + 1);
    if (key === "type") {
      packet.type = value;
    } else if (key === "status") {
      packet.status = value;
    } else if (key === "id") {
      packet.id = value;
    } else if (key === "loc") {
      packet.loc = value;
    } else if (key === "pw") {
      packet.pw = value;
    } else if (key === "mime") {
      packet.mimeRaw = value;
      packet.mime = decodeBase64Utf8(value);
    }
  }
  return packet;
}

function selectPreferredTextMimeType(mimeList: readonly string[]): string | undefined {
  const exactUtf8 = mimeList.find((mime) => mime.toLowerCase() === "text/plain;charset=utf-8");
  if (exactUtf8) {
    return exactUtf8;
  }
  const exactPlain = mimeList.find((mime) => mime.toLowerCase() === "text/plain");
  if (exactPlain) {
    return exactPlain;
  }
  return mimeList.find((mime) => mime.toLowerCase().startsWith("text/plain;"));
}

function mapStatusError(status: string): "denied" | "unsupported" | "busy" | undefined {
  if (status === "EPERM") {
    return "denied";
  }
  if (status === "ENOSYS") {
    return "unsupported";
  }
  if (status === "EBUSY") {
    return "busy";
  }
  return undefined;
}

export function createOsc5522ClipboardController<TPasteTarget = undefined>(params: {
  write: (data: string) => void;
  capturePasteTarget?: () => TPasteTarget;
  onPasteTransfer?: (done: Promise<void>, target?: TPasteTarget) => void;
  onPasteImage: (payload: {
    bytes: Buffer;
    mimeType: SupportedTuiImageMimeType;
    target?: TPasteTarget;
  }) => void;
  onPasteText: (text: string, target?: TPasteTarget) => void;
  onPasteError?: (message: string, target?: TPasteTarget) => void;
  maxBytes?: number;
}) {
  const maxBytes = params.maxBytes ?? TUI_IMAGE_ATTACH_MAX_BYTES;
  const sessionPasswordB64 = Buffer.from(randomUUID(), "utf8").toString("base64");
  let requestCounter = 0;
  let protocolSupported = false;
  let mode5522Enabled = false;
  let disposed = false;
  let activeRead: ActiveReadState | null = null;
  let activeExplicitRead = false;
  let unsolicitedPaste: UnsolicitedPasteState<TPasteTarget> | null = null;
  const queuedUnsolicitedPastes: QueuedUnsolicitedPaste<TPasteTarget>[] = [];

  const safeWrite = (data: string) => {
    if (disposed) {
      return;
    }
    try {
      params.write(data);
    } catch {}
  };

  const finishActiveRead = (result: InternalReadResult) => {
    const current = activeRead;
    if (!current) {
      return;
    }
    clearTimeout(current.timer);
    activeRead = null;
    current.resolve(result);
  };

  const sendReadRequest = (options: {
    mimePayload: string;
    maxResponseBytes: number;
    okTimeoutMs: number;
    dataTimeoutMs: number;
    loc?: string;
    pwB64?: string;
    nameB64?: string;
  }): Promise<InternalReadResult> => {
    if (disposed) {
      return Promise.resolve({ ok: false, reason: "unsupported" });
    }
    if (activeRead) {
      return Promise.resolve({ ok: false, reason: "busy" });
    }
    const id = `oc-${++requestCounter}`;
    const meta = [`type=read`, `id=${id}`];
    if (options.loc) {
      meta.push(`loc=${options.loc}`);
    }
    if (options.pwB64 && options.nameB64) {
      meta.push(`pw=${options.pwB64}`, `name=${options.nameB64}`);
    }
    const payloadB64 = Buffer.from(options.mimePayload, "utf8").toString("base64");
    return new Promise<InternalReadResult>((resolve) => {
      const timer = setTimeout(() => {
        finishActiveRead({ ok: false, reason: "timeout" });
      }, options.okTimeoutMs);
      timer.unref?.();
      activeRead = {
        id,
        maxBytes: options.maxResponseBytes,
        receivedOk: false,
        exceededLimit: false,
        chunksByMime: new Map(),
        totalBytes: 0,
        timer,
        dataTimeoutMs: options.dataTimeoutMs,
        resolve,
      };
      safeWrite(`${OSC_5522_PREFIX}${meta.join(":")};${payloadB64}${OSC_ST}`);
    });
  };

  const handleUnsolicitedPasteMimes = async (
    mimeListText: string,
    loc: string | undefined,
    pwB64: string | undefined,
    target: TPasteTarget | undefined,
  ) => {
    const mimeList = mimeListText
      .split(/\s+/u)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (mimeList.length === 0) {
      return;
    }
    const chosenImageMime = selectPreferredImageMimeType(mimeList);
    if (chosenImageMime) {
      const result = await sendReadRequest({
        mimePayload: chosenImageMime,
        maxResponseBytes: maxBytes,
        okTimeoutMs: resolveTimeoutMs("tui.tui-clipboard-osc5522.ok", 5_000),
        dataTimeoutMs: resolveTimeoutMs("tui.clipboard.paste", 30_000),
        loc,
        pwB64: pwB64 ?? sessionPasswordB64,
        nameB64: pwB64 ? PASTE_EVENT_NAME_B64 : CLIENT_NAME_B64,
      });
      if (disposed) {
        return;
      }
      if (!result.ok) {
        if (result.reason === "too-large") {
          if (target !== undefined) {
            params.onPasteError?.("pasted image exceeds size limit", target);
          } else {
            params.onPasteError?.("pasted image exceeds size limit");
          }
        } else if (result.reason === "denied") {
          if (target !== undefined) {
            params.onPasteError?.("clipboard paste permission denied by terminal", target);
          } else {
            params.onPasteError?.("clipboard paste permission denied by terminal");
          }
        }
        return;
      }
      const bytes =
        result.chunksByMime.get(chosenImageMime) ??
        [...result.chunksByMime.values()][0] ??
        Buffer.alloc(0);
      const normalizedMime = normalizeTuiImageMimeType(chosenImageMime);
      if (bytes.byteLength > 0 && normalizedMime) {
        params.onPasteImage({
          bytes,
          mimeType: normalizedMime,
          ...(target !== undefined ? { target } : {}),
        });
      }
      return;
    }

    const chosenTextMime = selectPreferredTextMimeType(mimeList);
    if (!chosenTextMime) {
      return;
    }
    const result = await sendReadRequest({
      mimePayload: chosenTextMime,
      maxResponseBytes: maxBytes,
      okTimeoutMs: resolveTimeoutMs("tui.tui-clipboard-osc5522.ok", 5_000),
      dataTimeoutMs: resolveTimeoutMs("tui.clipboard.paste-data", 15_000),
      loc,
      pwB64: pwB64 ?? sessionPasswordB64,
      nameB64: pwB64 ? PASTE_EVENT_NAME_B64 : CLIENT_NAME_B64,
    });
    if (disposed || !result.ok) {
      return;
    }
    const bytes =
      result.chunksByMime.get(chosenTextMime) ??
      [...result.chunksByMime.values()][0] ??
      Buffer.alloc(0);
    if (bytes.byteLength > 0) {
      if (target !== undefined) {
        params.onPasteText(bytes.toString("utf8"), target);
      } else {
        params.onPasteText(bytes.toString("utf8"));
      }
    }
  };

  const drainUnsolicitedPastes = () => {
    if (disposed || activeRead !== null || activeExplicitRead) {
      return;
    }
    const next = queuedUnsolicitedPastes.shift();
    if (!next) {
      return;
    }
    void handleUnsolicitedPasteMimes(next.mimeListText, next.loc, next.pwB64, next.target).finally(
      () => {
        next.resolve();
        drainUnsolicitedPastes();
      },
    );
  };

  const enqueueUnsolicitedPaste = (
    mimeListText: string,
    loc: string | undefined,
    pwB64: string | undefined,
    target: TPasteTarget | undefined,
  ) => {
    if (disposed || queuedUnsolicitedPastes.length >= MAX_QUEUED_UNSOLICITED_PASTES) {
      return;
    }
    let resolveTransfer = () => {};
    const done = new Promise<void>((resolve) => {
      resolveTransfer = resolve;
    });
    queuedUnsolicitedPastes.push({
      mimeListText,
      loc,
      pwB64,
      target,
      resolve: resolveTransfer,
    });
    if (target !== undefined) {
      params.onPasteTransfer?.(done, target);
    } else {
      params.onPasteTransfer?.(done);
    }
    drainUnsolicitedPastes();
  };

  const handlePacketForActiveRead = (current: ActiveReadState, packet: ParsedOsc5522Packet) => {
    const status = packet.status;
    if (!status) {
      return;
    }
    const mappedError = mapStatusError(status);
    if (mappedError) {
      finishActiveRead({ ok: false, reason: mappedError });
      return;
    }
    if (status === "OK") {
      if (!current.receivedOk) {
        current.receivedOk = true;
        clearTimeout(current.timer);
        current.timer = setTimeout(() => {
          finishActiveRead({ ok: false, reason: "timeout" });
        }, current.dataTimeoutMs);
        current.timer.unref?.();
      }
      return;
    }
    if (status === "DATA") {
      if (current.exceededLimit) {
        return;
      }
      const mimeKey = packet.mime ?? "";
      const estimatedBytes = estimateDecodedBase64Bytes(packet.payload);
      if (current.totalBytes + estimatedBytes > current.maxBytes) {
        current.exceededLimit = true;
        current.chunksByMime.clear();
        return;
      }
      const decoded = decodeBase64Bytes(packet.payload);
      if (!decoded) {
        return;
      }
      current.totalBytes += decoded.byteLength;
      if (current.totalBytes > current.maxBytes) {
        current.exceededLimit = true;
        current.chunksByMime.clear();
        return;
      }
      const list = current.chunksByMime.get(mimeKey) ?? [];
      list.push(decoded);
      current.chunksByMime.set(mimeKey, list);
      return;
    }
    if (status === "DONE") {
      if (current.exceededLimit) {
        finishActiveRead({ ok: false, reason: "too-large" });
        return;
      }
      const joined = new Map<string, Buffer>();
      for (const [mime, chunks] of current.chunksByMime.entries()) {
        joined.set(mime, Buffer.concat(chunks));
      }
      finishActiveRead({ ok: true, chunksByMime: joined });
    }
  };

  const handlePacketForUnsolicitedPaste = (packet: ParsedOsc5522Packet) => {
    const status = packet.status;
    if (!status) {
      return;
    }
    if (mapStatusError(status)) {
      unsolicitedPaste = null;
      return;
    }
    if (status === "OK") {
      unsolicitedPaste = {
        loc: packet.loc,
        pw: packet.pw,
        chunks: [],
        totalBytes: 0,
        target: params.capturePasteTarget?.(),
      };
      return;
    }
    if (status === "DATA") {
      if (!unsolicitedPaste) {
        unsolicitedPaste = {
          loc: packet.loc,
          pw: packet.pw,
          chunks: [],
          totalBytes: 0,
          target: params.capturePasteTarget?.(),
        };
      }
      if (packet.pw && !unsolicitedPaste.pw) {
        unsolicitedPaste.pw = packet.pw;
      }
      if (packet.loc && !unsolicitedPaste.loc) {
        unsolicitedPaste.loc = packet.loc;
      }
      if (packet.mime === "." || packet.mimeRaw === MIME_LIST_PAYLOAD_B64) {
        const estimatedBytes = estimateDecodedBase64Bytes(packet.payload);
        if (unsolicitedPaste.totalBytes + estimatedBytes <= 64 * 1024) {
          const decoded = decodeBase64Bytes(packet.payload);
          if (decoded && unsolicitedPaste.totalBytes + decoded.byteLength <= 64 * 1024) {
            unsolicitedPaste.chunks.push(decoded);
            unsolicitedPaste.totalBytes += decoded.byteLength;
          }
        }
      }
      return;
    }
    if (status === "DONE") {
      const completed = unsolicitedPaste;
      unsolicitedPaste = null;
      if (!completed) {
        return;
      }
      const pw = packet.pw ?? completed.pw;
      const mimeListText = Buffer.concat(completed.chunks).toString("utf8");
      enqueueUnsolicitedPaste(mimeListText, completed.loc, pw, completed.target);
    }
  };

  return {
    probeSupport() {
      safeWrite(DECRQM_MODE_5522);
    },
    isSupported() {
      return protocolSupported;
    },
    handleInput(data: string): { consume: true } | undefined {
      if (data.startsWith("\u001b[")) {
        const match = DECRPM_MODE_5522_REGEX.exec(data.slice(1));
        if (match) {
          const ps = Number.parseInt(match[1] ?? "0", 10);
          if (ps === 1 || ps === 2 || ps === 3) {
            protocolSupported = true;
            if (ps === 2) {
              mode5522Enabled = true;
              safeWrite(DECSET_MODE_5522);
            }
          }
          return { consume: true };
        }
      }
      if (!data.startsWith(OSC_5522_PREFIX)) {
        return undefined;
      }
      const packet = parseOsc5522Packet(data);
      if (!packet) {
        return { consume: true };
      }
      protocolSupported = true;
      if (packet.type !== "read") {
        return { consume: true };
      }
      if (packet.id !== undefined) {
        if (activeRead !== null && packet.id === activeRead.id) {
          handlePacketForActiveRead(activeRead, packet);
        }
        return { consume: true };
      }
      if (unsolicitedPaste !== null || packet.pw !== undefined) {
        handlePacketForUnsolicitedPaste(packet);
      } else if (activeRead !== null) {
        handlePacketForActiveRead(activeRead, packet);
      } else {
        handlePacketForUnsolicitedPaste(packet);
      }
      return { consume: true };
    },
    async readClipboardImage(options?: {
      okTimeoutMs?: number;
      dataTimeoutMs?: number;
    }): Promise<Osc5522ImageReadResult> {
      if (activeExplicitRead) {
        return { ok: false, reason: "busy" };
      }
      activeExplicitRead = true;
      try {
        const listResult = await sendReadRequest({
          mimePayload: ".",
          maxResponseBytes: 64 * 1024,
          okTimeoutMs: options?.okTimeoutMs ?? (protocolSupported ? 2_000 : 500),
          dataTimeoutMs: resolveTimeoutMs("tui.clipboard.query", 5_000),
          pwB64: sessionPasswordB64,
          nameB64: CLIENT_NAME_B64,
        });
        if (!listResult.ok) {
          return listResult;
        }
        const mimeBytes =
          listResult.chunksByMime.get(".") ??
          [...listResult.chunksByMime.values()][0] ??
          Buffer.alloc(0);
        const mimeList = mimeBytes
          .toString("utf8")
          .split(/\s+/u)
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        const chosenMime = selectPreferredImageMimeType(mimeList);
        if (!chosenMime) {
          return { ok: false, reason: "no-image" };
        }
        const imageResult = await sendReadRequest({
          mimePayload: chosenMime,
          maxResponseBytes: maxBytes,
          okTimeoutMs: options?.dataTimeoutMs ?? resolveTimeoutMs("tui.clipboard.read", 30_000),
          dataTimeoutMs: options?.dataTimeoutMs ?? resolveTimeoutMs("tui.clipboard.read", 30_000),
          pwB64: sessionPasswordB64,
          nameB64: CLIENT_NAME_B64,
        });
        if (!imageResult.ok) {
          return imageResult;
        }
        const bytes =
          imageResult.chunksByMime.get(chosenMime) ??
          [...imageResult.chunksByMime.values()][0] ??
          Buffer.alloc(0);
        const normalizedMime = normalizeTuiImageMimeType(chosenMime);
        if (bytes.byteLength === 0 || !normalizedMime) {
          return { ok: false, reason: "no-image" };
        }
        return { ok: true, bytes, mimeType: normalizedMime };
      } finally {
        activeExplicitRead = false;
        drainUnsolicitedPastes();
      }
    },
    dispose() {
      if (disposed) {
        return;
      }
      if (mode5522Enabled) {
        safeWrite(DECRST_MODE_5522);
        mode5522Enabled = false;
      }
      disposed = true;
      unsolicitedPaste = null;
      while (queuedUnsolicitedPastes.length > 0) {
        queuedUnsolicitedPastes.shift()?.resolve();
      }
      finishActiveRead({ ok: false, reason: "unsupported" });
    },
  };
}
