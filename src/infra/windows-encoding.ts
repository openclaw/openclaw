import { spawnSync } from "node:child_process";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import iconv from "iconv-lite";
import { resolveDiagnosticProcessEnv } from "./process-env.js";
import { assertAppContainerSpawnSupported } from "./windows-appcontainer-spawn.js";
import { getWindowsCmdExePath, queryWindowsRegistryValue } from "./windows-install-roots.js";

const WINDOWS_CODEPAGE_ENCODING_MAP: Record<number, string> = {
  65001: "utf-8",
  54936: "gb18030",
  874: "windows-874",
  936: "gbk",
  950: "big5",
  932: "shift_jis",
  949: "euc-kr",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  866: "cp866",
};
const WINDOWS_ENCODING_PROBE_TIMEOUT_MS = 5_000;

const WINDOWS_NLS_CODEPAGE_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage";

const WINDOWS_OEM_CODEPAGE_ENCODING_MAP: Record<number, string> = {
  65001: "utf-8",
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  1258: "windows-1258",
  437: "cp437",
  720: "cp720",
  737: "cp737",
  775: "cp775",
  850: "cp850",
  852: "cp852",
  855: "cp855",
  857: "cp857",
  858: "cp858",
  860: "cp860",
  861: "cp861",
  862: "cp862",
  863: "cp863",
  865: "cp865",
  866: "cp866",
  869: "cp869",
};
const WINDOWS_OEM_ENCODING_CODEPAGE_MAP = new Map(
  Object.entries(WINDOWS_OEM_CODEPAGE_ENCODING_MAP).map(([codePage, encoding]) => [
    encoding,
    Number.parseInt(codePage, 10),
  ]),
);

let cachedWindowsConsoleEncoding: string | null | undefined;
let cachedWindowsSystemEncoding: string | null | undefined;
let cachedWindowsOemCodePage: number | null | undefined;

function parseWindowsCodePage(raw: string): number | null {
  const codePage = Number(raw.match(/\b(\d{3,5})\b/)?.[1]);
  return codePage > 0 ? codePage : null;
}

export function resolveWindowsConsoleEncoding(): string | null {
  if (process.platform !== "win32") {
    return null;
  }
  if (cachedWindowsConsoleEncoding !== undefined) {
    return cachedWindowsConsoleEncoding;
  }
  // Consoles start on the OEM code page, but chcp can select an ANSI one.
  cachedWindowsConsoleEncoding = probeWindowsEncoding(
    getWindowsCmdExePath,
    ["/d", "/s", "/c", "chcp"],
    { ...WINDOWS_CODEPAGE_ENCODING_MAP, ...WINDOWS_OEM_CODEPAGE_ENCODING_MAP },
  );
  return cachedWindowsConsoleEncoding;
}

function resolveWindowsSystemEncoding(): string | null {
  if (process.platform !== "win32") {
    return null;
  }
  if (cachedWindowsSystemEncoding !== undefined) {
    return cachedWindowsSystemEncoding;
  }
  cachedWindowsSystemEncoding = probeWindowsEncoding(
    () => "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[Text.Encoding]::Default.CodePage"],
    WINDOWS_CODEPAGE_ENCODING_MAP,
  );
  return cachedWindowsSystemEncoding;
}

function probeWindowsEncoding(
  command: () => string,
  args: string[],
  encodings: Record<number, string>,
): string | null {
  assertAppContainerSpawnSupported();
  try {
    const result = spawnSync(command(), args, {
      env: resolveDiagnosticProcessEnv(),
      windowsHide: true,
      encoding: "utf8",
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: WINDOWS_ENCODING_PROBE_TIMEOUT_MS,
    });
    const codePage = parseWindowsCodePage(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    return codePage !== null ? (encodings[codePage] ?? null) : null;
  } catch {
    return null;
  }
}

export function resolveWindowsOemEncoding(): string | null {
  const codePage = resolveWindowsOemCodePage();
  return codePage !== null ? (WINDOWS_OEM_CODEPAGE_ENCODING_MAP[codePage] ?? null) : null;
}

export function resolveWindowsOemCodePage(): number | null {
  if (process.platform !== "win32") {
    return null;
  }
  if (cachedWindowsOemCodePage !== undefined) {
    return cachedWindowsOemCodePage;
  }
  const raw = queryWindowsRegistryValue(WINDOWS_NLS_CODEPAGE_KEY, "OEMCP");
  cachedWindowsOemCodePage = raw === null ? null : parseWindowsCodePage(raw);
  return cachedWindowsOemCodePage;
}

export function resolveWindowsOemCodePageForEncoding(encoding: string): number | null {
  return WINDOWS_OEM_ENCODING_CODEPAGE_MAP.get(encoding) ?? null;
}

export function decodeWindowsOutputBuffer(params: {
  buffer: Buffer;
  platform?: NodeJS.Platform;
  windowsEncoding?: string | null;
}): string {
  return decodeWindowsBufferWithFallback({
    ...params,
    resolveFallbackEncoding: () => params.windowsEncoding ?? resolveWindowsConsoleEncoding(),
  });
}

export function decodeWindowsTextFileBuffer(
  params: Parameters<typeof decodeWindowsOutputBuffer>[0],
): string {
  return createWindowsTextFileDecoder({ ...params, prefix: params.buffer }).decode(params.buffer);
}

export function createWindowsTextFileDecoder(params: {
  prefix: Buffer;
  complete?: boolean;
  platform?: NodeJS.Platform;
  windowsEncoding?: string | null;
}): TextDecoder {
  const [first, second] = params.prefix;
  if ((first === 0xff && second === 0xfe) || (first === 0xfe && second === 0xff)) {
    return new TextDecoder(first === 0xff ? "utf-16le" : "utf-16be");
  }
  if ((params.platform ?? process.platform) !== "win32") {
    return new TextDecoder("utf-8", { ignoreBOM: true });
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(params.prefix, {
      stream: params.complete === false,
    });
    return new TextDecoder("utf-8");
  } catch {
    const encoding = params.windowsEncoding ?? resolveWindowsSystemEncoding();
    if (encoding && normalizeLowercaseStringOrEmpty(encoding) !== "utf-8") {
      try {
        return new TextDecoder(encoding);
      } catch {}
    }
    return new TextDecoder("utf-8", { ignoreBOM: true });
  }
}

function decodeUtf16BomBuffer(buffer: Buffer): string | undefined {
  const [first, second] = buffer;
  return (first === 0xff && second === 0xfe) || (first === 0xfe && second === 0xff)
    ? new TextDecoder(first === 0xff ? "utf-16le" : "utf-16be").decode(buffer)
    : undefined;
}

type OutputTextDecoder = {
  decode(buffer?: Buffer, options?: { stream?: boolean }): string;
};

function createLegacyDecoder(encoding: string): OutputTextDecoder {
  try {
    return new TextDecoder(encoding);
  } catch (error) {
    if (!iconv.encodingExists(encoding)) {
      throw error;
    }
    // The OEM pages TextDecoder lacks are single-byte, so chunks decode independently.
    return { decode: (buffer) => (buffer ? iconv.decode(buffer, encoding) : "") };
  }
}

function decodeWindowsBufferWithFallback(params: {
  buffer: Buffer;
  platform?: NodeJS.Platform;
  resolveFallbackEncoding: () => string | null;
}): string {
  const platform = params.platform ?? process.platform;
  if (platform !== "win32") {
    return params.buffer.toString("utf8");
  }

  const utf16 = decodeUtf16BomBuffer(params.buffer);
  if (utf16 !== undefined) {
    return utf16;
  }

  const utf8 = decodeStrictUtf8(params.buffer);
  if (utf8 !== null) {
    return utf8;
  }

  const encoding = params.resolveFallbackEncoding();
  if (!encoding || normalizeLowercaseStringOrEmpty(encoding) === "utf-8") {
    return params.buffer.toString("utf8");
  }
  try {
    return createLegacyDecoder(encoding).decode(params.buffer);
  } catch {
    return params.buffer.toString("utf8");
  }
}

export function createWindowsOutputDecoder(params?: {
  platform?: NodeJS.Platform;
  preserveUtf8Bom?: boolean;
  windowsEncoding?: string | null;
}): {
  decode(chunk: Buffer | string): string;
  flush(): string;
} {
  const platform = params?.platform ?? process.platform;
  const encoding =
    platform === "win32" ? (params?.windowsEncoding ?? resolveWindowsConsoleEncoding()) : null;
  const normalizedEncoding = normalizeLowercaseStringOrEmpty(encoding);
  const legacyDecoder =
    platform === "win32" && encoding && normalizedEncoding !== "utf-8"
      ? createLegacyDecoder(encoding)
      : null;
  const preserveUtf8Bom = params?.preserveUtf8Bom === true;
  let decoder: OutputTextDecoder = new TextDecoder(
    "utf-8",
    legacyDecoder
      ? {
          fatal: true,
          ...(preserveUtf8Bom ? { ignoreBOM: true } : {}),
        }
      : preserveUtf8Bom
        ? { ignoreBOM: true }
        : undefined,
  );
  let pendingUtf8Bytes = Buffer.alloc(0);
  let pendingBomByte: number | null | undefined = platform === "win32" ? undefined : null;
  let utf16Decoder: TextDecoder | null = null;

  const decodeCurrent = (buffer?: Buffer): string => {
    const options = buffer === undefined ? undefined : { stream: true };
    if (!legacyDecoder || decoder === legacyDecoder) {
      return decoder.decode(buffer, options);
    }
    try {
      const decoded = decoder.decode(buffer, options);
      const trailingBuffer =
        buffer && buffer.length < 4 && pendingUtf8Bytes.length > 0
          ? Buffer.concat([pendingUtf8Bytes, buffer])
          : buffer;
      pendingUtf8Bytes = trailingBuffer
        ? Buffer.from(getTrailingIncompleteUtf8Bytes(trailingBuffer))
        : Buffer.alloc(0);
      return decoded;
    } catch {
      const replayBuffer =
        buffer === undefined
          ? pendingUtf8Bytes
          : pendingUtf8Bytes.length > 0
            ? Buffer.concat([pendingUtf8Bytes, buffer])
            : buffer;
      decoder = legacyDecoder;
      pendingUtf8Bytes = Buffer.alloc(0);
      return buffer !== undefined || replayBuffer.length > 0
        ? legacyDecoder.decode(replayBuffer, options)
        : "";
    }
  };

  return {
    decode(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (utf16Decoder) {
        return utf16Decoder.decode(buffer, { stream: true });
      }
      if (pendingBomByte === null || buffer.length === 0) {
        return pendingBomByte === null ? decodeCurrent(buffer) : "";
      }

      const candidate =
        pendingBomByte === undefined
          ? buffer
          : Buffer.concat([Buffer.from([pendingBomByte]), buffer]);
      const [first, second] = candidate;
      if (second === undefined && (first === 0xff || first === 0xfe)) {
        pendingBomByte = first;
        return "";
      }
      pendingBomByte = null;
      if ((first === 0xff && second === 0xfe) || (first === 0xfe && second === 0xff)) {
        utf16Decoder = new TextDecoder(first === 0xff ? "utf-16le" : "utf-16be");
        return utf16Decoder.decode(candidate, { stream: true });
      }
      return decodeCurrent(candidate);
    },
    flush() {
      if (utf16Decoder) {
        return utf16Decoder.decode();
      }
      const pending = typeof pendingBomByte === "number" ? Buffer.from([pendingBomByte]) : null;
      pendingBomByte = null;
      return (pending ? decodeCurrent(pending) : "") + decodeCurrent();
    },
  };
}

function getTrailingIncompleteUtf8Bytes(buffer: Buffer): Buffer {
  let index = buffer.length - 1;
  let continuationBytes = 0;
  while (index >= 0 && continuationBytes < 3) {
    const byte = buffer.readUInt8(index);
    if (byte < 0x80 || byte > 0xbf) {
      break;
    }
    continuationBytes += 1;
    index -= 1;
  }
  if (index < 0) {
    return buffer;
  }

  const sequenceLength = getUtf8SequenceLength(buffer.readUInt8(index));
  if (sequenceLength <= 1) {
    return Buffer.alloc(0);
  }

  const availableBytes = continuationBytes + 1;
  return availableBytes < sequenceLength ? buffer.subarray(index) : Buffer.alloc(0);
}

function getUtf8SequenceLength(byte: number): number {
  if (byte >= 0xc2 && byte <= 0xdf) {
    return 2;
  }
  if (byte >= 0xe0 && byte <= 0xef) {
    return 3;
  }
  if (byte >= 0xf0 && byte <= 0xf4) {
    return 4;
  }
  return 1;
}

function decodeStrictUtf8(buffer: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return null;
  }
}
