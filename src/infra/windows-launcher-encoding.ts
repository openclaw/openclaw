import iconv from "iconv-lite";
import {
  resolveWindowsOemCodePage,
  resolveWindowsOemCodePageForEncoding,
  resolveWindowsOemEncoding,
} from "./windows-encoding.js";

const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);

const WHATWG_VERIFIABLE_ENCODINGS = new Set(["gbk", "big5", "shift_jis", "windows-874"]);

const LAUNCHER_ENCODING_MARKER_PREFIX = "@rem openclaw-launcher-encoding=";
const LAUNCHER_ENCODING_MARKER_RE = /^@rem openclaw-launcher-encoding=(\S+)\s*$/;
const LAUNCHER_CODEPAGE_PREAMBLE_RE = /^@chcp \d+ >nul\s*$/;

export function encodeWindowsLauncherScript(params: {
  format: "cmd" | "vbs";
  content: string;
}): Buffer {
  if (params.format === "vbs") {
    return Buffer.concat([UTF16LE_BOM, Buffer.from(params.content, "utf16le")]);
  }
  if (!/[^\p{ASCII}]/u.test(params.content)) {
    if (process.platform === "win32") {
      const codePage = resolveWindowsOemCodePage();
      if (codePage === null || codePage === 864) {
        throw new Error(
          "Windows cmd launcher script cannot be written safely because the Windows OEM code page is unavailable or remaps ASCII syntax.",
        );
      }
    }
    return Buffer.from(params.content, "utf8");
  }
  const encoding = resolveWindowsOemEncoding();
  if (!encoding || !iconv.encodingExists(encoding)) {
    throw new Error(
      "Windows cmd launcher script contains non-ASCII content, but the Windows OEM code page is unavailable or unsupported; writing UTF-8 would make cmd.exe misread the script. Switch Windows to UTF-8 (code page 65001) or remove the non-ASCII content.",
    );
  }
  const codePage = resolveWindowsOemCodePageForEncoding(encoding);
  if (codePage === null) {
    return Buffer.from(params.content, "utf8");
  }
  const marked = `@chcp ${codePage} >nul\r\n${LAUNCHER_ENCODING_MARKER_PREFIX}${encoding}\r\n${params.content}`;
  const encoded = iconv.encode(marked, encoding);
  const decoded = WHATWG_VERIFIABLE_ENCODINGS.has(encoding)
    ? new TextDecoder(encoding).decode(encoded)
    : iconv.decode(encoded, encoding);
  const windowsWouldPrecompose =
    encoding === "windows-1258" && decoded.normalize("NFC") !== decoded;
  if (decoded !== marked || windowsWouldPrecompose) {
    throw new Error(
      `Windows ${params.format} launcher script contains characters that cannot be represented in the Windows console code page (${encoding}); cmd.exe would misread the script. Remove those characters or switch Windows to UTF-8 (code page 65001).`,
    );
  }
  return encoded;
}

export function decodeWindowsLauncherScript(params: { buffer: Buffer }): string {
  const { buffer } = params;
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }
  let markerStart = 0;
  let newlineIndex = buffer.indexOf(0x0a);
  if (
    newlineIndex !== -1 &&
    LAUNCHER_CODEPAGE_PREAMBLE_RE.test(buffer.subarray(0, newlineIndex).toString("latin1"))
  ) {
    markerStart = newlineIndex + 1;
    newlineIndex = buffer.indexOf(0x0a, markerStart);
  }
  if (newlineIndex !== -1) {
    const marker = LAUNCHER_ENCODING_MARKER_RE.exec(
      buffer.subarray(markerStart, newlineIndex).toString("latin1"),
    );
    if (marker?.[1] && iconv.encodingExists(marker[1])) {
      return iconv.decode(buffer.subarray(newlineIndex + 1), marker[1]);
    }
  }
  return buffer.toString("utf8");
}
