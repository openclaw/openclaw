import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { Evidence } from "./model.js";
import { PublicationFiles } from "./publication-files.js";
import { boundedPassageDigest, fileStatStamp } from "./scan-primitives.js";

export function withEvidenceFile<T>(
  root: string,
  relative: string,
  read: (fd: number, size: number, stamp: string) => T,
): T {
  if (!relative.startsWith("artifacts/")) {
    throw new Error("Evidence must be within artifacts/");
  }
  const files = new PublicationFiles(root),
    filename = files.guard(relative);
  const before = fs.lstatSync(filename, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) {
    throw new Error("Unsafe evidence file");
  }
  const fd = fs.openSync(
    filename,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      !opened.isFile() ||
      opened.nlink !== 1n
    ) {
      throw new Error("Evidence changed");
    }
    const result = read(fd, Number(opened.size), fileStatStamp(opened));
    const after = fs.lstatSync(files.guard(relative), { bigint: true }),
      end = fs.fstatSync(fd, { bigint: true });
    if (
      [after, end].some(
        (s) =>
          s.ino !== opened.ino ||
          s.dev !== opened.dev ||
          s.size !== opened.size ||
          s.mtimeNs !== opened.mtimeNs ||
          s.ctimeNs !== opened.ctimeNs ||
          s.nlink !== 1n,
      )
    ) {
      throw new Error("Evidence changed while reading");
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

export type OriginalSink = { start(size: number): void; write(bytes: Uint8Array): void };

export function inspectEvidence(root: string, e: Evidence, previewChars = 0, sink?: OriginalSink) {
  return withEvidenceFile(root, e.path, evidencePassageReader(e, previewChars, sink));
}

export const isTextualEvidence = (e: Omit<Evidence, "sha256">) =>
  e.start_line !== undefined ||
  e.end_line !== undefined ||
  (e.mediaType ?? "").startsWith("text/") ||
  /(?:json|xml|yaml|javascript)/.test(e.mediaType ?? "") ||
  /\.(txt|md|csv|json|jsonl|ya?ml|log|xml|html|ts|js)$/i.test(e.filename ?? e.path);

export function createEvidenceLineParser(
  startLine: number,
  endLine: number | null | undefined,
  collect: (part: string) => void,
) {
  const lastLine = endLine ?? Infinity;
  let line = 1,
    pendingCR = "";
  return {
    get lineCount() {
      return line;
    },
    consume(input: string, final = false) {
      let value = pendingCR + input;
      pendingCR = "";
      if (!final && value.endsWith("\r")) {
        pendingCR = "\r";
        value = value.slice(0, -1);
      }
      const parts = value.replace(/\r\n/g, "\n").split("\n");
      for (let i = 0; i < parts.length; i++) {
        const hasNewline = i < parts.length - 1;
        if (line >= startLine && line <= lastLine) {
          collect(parts[i]!);
          if (hasNewline && line < lastLine) {
            collect("\n");
          }
        }
        if (hasNewline) {
          line++;
        }
      }
    },
  };
}

export function evidencePassageReader(
  e: Omit<Evidence, "sha256"> & { sha256: string | null },
  previewChars: number,
  sink?: OriginalSink,
) {
  const ranged = e.start_line !== undefined || e.end_line !== undefined;
  if (
    ranged &&
    (e.start_line === undefined || e.end_line === undefined || e.end_line < e.start_line)
  ) {
    throw new Error("Invalid evidence line range");
  }
  const textual = isTextualEvidence(e);
  const needsText = textual && (previewChars > 0 || ranged || Boolean(e.quote));
  return (fd: number, size: number) => {
    if (e.size !== undefined && e.size !== size) {
      throw new Error("Evidence hash or size does not match");
    }
    sink?.start(size);
    const hash = createHash("sha256"),
      buffer = Buffer.allocUnsafe(65536);
    const decoder = needsText ? new TextDecoder("utf-8", { fatal: true }) : undefined;
    let used = 0,
      excerpt = "",
      previewComplete = previewChars === 0,
      excerptChars = 0,
      tail = "",
      found = !e.quote,
      validText = true;
    const lines = needsText
      ? createEvidenceLineParser(e.start_line ?? 1, e.end_line, (s) => {
          excerptChars += s.length;
          if (!previewComplete) {
            const piece = truncateUtf16Safe(s, previewChars - excerpt.length);
            excerpt += piece;
            previewComplete = piece.length < s.length || excerpt.length === previewChars;
          }
          if (e.quote && !found) {
            const part = tail + s;
            found = part.includes(e.quote);
            tail = part.slice(-e.quote.length);
          }
        })
      : undefined;
    while (used < size) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - used), used);
      if (!n) {
        throw new Error("Evidence truncated");
      }
      const chunk = buffer.subarray(0, n);
      hash.update(chunk);
      sink?.write(chunk);
      used += n;
      if (decoder && lines && validText) {
        try {
          lines.consume(decoder.decode(chunk, { stream: true }));
        } catch {
          validText = false;
        }
      }
    }
    if (decoder && lines && validText) {
      try {
        lines.consume(decoder.decode(), true);
      } catch {
        validText = false;
      }
    }
    const sha256 = hash.digest("hex");
    if (e.sha256 !== null && sha256 !== e.sha256) {
      throw new Error("Evidence hash or size does not match");
    }
    if (
      (ranged && (!validText || e.end_line! > lines!.lineCount)) ||
      (e.quote && (!validText || !found))
    ) {
      throw new Error("Evidence locator does not match");
    }
    return {
      size,
      sha256,
      excerpt: validText ? excerpt : "",
      excerptTruncated: validText && excerptChars > excerpt.length,
    };
  };
}

const BUFFERED_EVIDENCE_BYTES = 16 * 1024 * 1024;
type LoadedEvidence = {
  size: number;
  sha256: string;
  bytes: Buffer;
  text?: string | null;
  lines?: string[];
};
function readBufferedFile(fd: number, size: number): LoadedEvidence {
  const bytes = Buffer.alloc(size);
  for (let used = 0; used < size;) {
    const n = fs.readSync(fd, bytes, used, size - used, used);
    if (!n) {
      throw new Error("Evidence truncated");
    }
    used += n;
  }
  return { size, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
}

const DETERMINISTIC =
  /does not match|Invalid evidence line range|must be within artifacts|Unsafe evidence file|Evidence truncated/;

export type VerifiedEvidence = Map<
  string,
  {
    stamp: string;
    passage?: { maxBytes: number; digest: string | undefined };
    outcome: Omit<ReturnType<typeof inspectEvidence>, "excerpt" | "excerptTruncated"> | Error;
  }
>;

function evidenceVerificationKey(e: Evidence): string {
  return JSON.stringify([
    e.path,
    e.sha256,
    e.size,
    e.start_line,
    e.end_line,
    e.quote,
    e.mediaType,
    e.filename,
  ]);
}

export function verifyEvidenceFileHandle(
  fd: number,
  size: number,
  stamp: string,
  e: Evidence,
  verified?: VerifiedEvidence,
): void {
  const key = evidenceVerificationKey(e);
  const settled = settledStamp(stamp);
  const entry = verified?.get(key);
  if (settled && entry?.stamp === stamp) {
    if (entry.outcome instanceof Error) {
      throw entry.outcome;
    }
    return;
  }
  try {
    const result = evidencePassageReader(e, 0)(fd, size);
    if (verified) {
      if (settled) {
        verified.set(key, { stamp, outcome: { size: result.size, sha256: result.sha256 } });
      } else {
        verified.delete(key);
      }
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (verified) {
      if (settled && DETERMINISTIC.test(failure.message)) {
        failure.stack = String(failure.stack);
        verified.set(key, { stamp, outcome: failure });
      } else {
        verified.delete(key);
      }
    }
    throw failure;
  }
}

export class EvidenceInspector {
  private readonly files = new Map<string, LoadedEvidence | "stream" | Error>();
  private bufferedBytes = 0;
  readonly stamps = new Map<string, string>();
  readonly used = new Set<string>();
  constructor(
    private readonly root: string,
    private readonly verified?: VerifiedEvidence,
  ) {}
  originalBytes(evidence: Evidence, size: number): Uint8Array {
    const loaded = this.files.get(evidence.path);
    if (
      loaded &&
      loaded !== "stream" &&
      !(loaded instanceof Error) &&
      loaded.sha256 === evidence.sha256
    ) {
      return loaded.bytes;
    }
    return withEvidenceFile(this.root, evidence.path, (fd, currentSize) => {
      if (currentSize !== size) {
        throw new Error("Evidence hash or size does not match");
      }
      const file = readBufferedFile(fd, size);
      if (file.sha256 !== evidence.sha256) {
        throw new Error("Evidence hash or size does not match");
      }
      return file.bytes;
    });
  }
  inspect(e: Evidence, previewChars = 0): ReturnType<typeof inspectEvidence> {
    if (previewChars || !this.verified) {
      return this.check(e, previewChars);
    }
    const { key, stamp, settled, known } = this.verification(e);
    if (known) {
      if (known.outcome instanceof Error) {
        throw known.outcome;
      }
      return { ...known.outcome, excerpt: "", excerptTruncated: false };
    }
    try {
      const result = this.check(e, 0);
      if (settled) {
        this.verified.set(key, { stamp, outcome: { size: result.size, sha256: result.sha256 } });
      } else {
        this.verified.delete(key);
      }
      return result;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (settled && DETERMINISTIC.test(failure.message)) {
        failure.stack = String(failure.stack);
        this.verified.set(key, { stamp, outcome: failure });
      } else {
        this.verified.delete(key);
      }
      throw failure;
    }
  }
  passageDigest(e: Evidence, maxBytes: number): string | undefined {
    const { key, stamp, settled, known } = this.verification(e);
    if (known?.outcome instanceof Error) {
      throw known.outcome;
    }
    if (known?.passage?.maxBytes === maxBytes) {
      return known.passage.digest;
    }
    const checked = this.check(e, maxBytes);
    const digest = boundedPassageDigest(checked.excerpt, maxBytes, checked.excerptTruncated);
    if (settled) {
      this.verified?.set(key, {
        stamp,
        outcome: { size: checked.size, sha256: checked.sha256 },
        passage: { maxBytes, digest },
      });
    }
    return digest;
  }
  private verification(e: Evidence) {
    const key = evidenceVerificationKey(e);
    this.used.add(key);
    let stamp = this.stamps.get(e.path);
    if (stamp === undefined) {
      this.stamps.set(e.path, (stamp = fileStamp(this.root, e.path)));
    }
    const settled = settledStamp(stamp);
    const entry = this.verified?.get(key);
    return { key, stamp, settled, known: settled && entry?.stamp === stamp ? entry : undefined };
  }
  private check(e: Evidence, previewChars: number): ReturnType<typeof inspectEvidence> {
    const ranged = e.start_line !== undefined || e.end_line !== undefined;
    if (
      ranged &&
      (e.start_line === undefined || e.end_line === undefined || e.end_line < e.start_line)
    ) {
      throw new Error("Invalid evidence line range");
    }
    const file = this.load(e.path);
    if (file === "stream") {
      return inspectEvidence(this.root, e, previewChars);
    }
    if (file.sha256 !== e.sha256 || (e.size !== undefined && e.size !== file.size)) {
      throw new Error("Evidence hash or size does not match");
    }
    if (!isTextualEvidence(e)) {
      if (e.quote) {
        throw new Error("Evidence locator does not match");
      }
      return { size: file.size, sha256: file.sha256, excerpt: "", excerptTruncated: false };
    }
    if (!ranged && !e.quote && previewChars === 0) {
      return { size: file.size, sha256: file.sha256, excerpt: "", excerptTruncated: false };
    }
    if (file.text === undefined) {
      try {
        file.text = new TextDecoder("utf-8", { fatal: true })
          .decode(file.bytes)
          .replace(/\r\n/g, "\n");
      } catch {
        file.text = null;
      }
    }
    if (file.text === null) {
      if (ranged || e.quote) {
        throw new Error("Evidence locator does not match");
      }
      return { size: file.size, sha256: file.sha256, excerpt: "", excerptTruncated: false };
    }
    let cited = file.text;
    if (ranged) {
      file.lines ??= file.text.split("\n");
      if (e.end_line! > file.lines.length) {
        throw new Error("Evidence locator does not match");
      }
      cited = file.lines.slice(e.start_line! - 1, e.end_line!).join("\n");
    }
    if (e.quote && !cited.includes(e.quote)) {
      throw new Error("Evidence locator does not match");
    }
    const excerpt = truncateUtf16Safe(cited, previewChars);
    return {
      size: file.size,
      sha256: file.sha256,
      excerpt,
      excerptTruncated: cited.length > excerpt.length,
    };
  }
  private load(relative: string): LoadedEvidence | "stream" {
    const known = this.files.get(relative);
    if (known instanceof Error) {
      throw known;
    }
    if (known) {
      return known;
    }
    if (!this.stamps.has(relative)) {
      this.stamps.set(relative, fileStamp(this.root, relative));
    }
    try {
      const loaded = withEvidenceFile(
        this.root,
        relative,
        (fd, size): LoadedEvidence | "stream" => {
          if (this.bufferedBytes + size > BUFFERED_EVIDENCE_BYTES) {
            return "stream";
          }
          const file = readBufferedFile(fd, size);
          this.bufferedBytes += size;
          return file;
        },
      );
      this.files.set(relative, loaded);
      return loaded;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.files.set(relative, failure);
      throw failure;
    }
  }
}

const RACY_MS = 2000;
export function settledStamp(stamp: string, now = Date.now()): boolean {
  if (!/^\d+(?::\d+){5}$/.test(stamp)) {
    return false;
  }
  const [mtimeNs, ctimeNs] = stamp
    .split(":")
    .slice(-2)
    .map((value) => BigInt(value));
  const newest = Number((mtimeNs! > ctimeNs! ? mtimeNs! : ctimeNs!) / 1_000_000n);
  return now - newest > RACY_MS;
}

export function fileStamp(root: string, relative: string): string {
  try {
    return fileStatStamp(fs.lstatSync(`${root}/${relative}`, { bigint: true }));
  } catch (e) {
    // SAFETY: lstatSync throws Node Error objects; code is optional on ErrnoException.
    return `error:${(e as NodeJS.ErrnoException).code ?? "unknown"}`;
  }
}
