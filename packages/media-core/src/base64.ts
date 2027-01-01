const CANONICAL_CHUNK_CHARS = 64 * 1024;

export function estimateBase64DecodedBytes(base64: string): number {
  const padding =
    base64.length % 4 === 0 && base64.endsWith("=") ? (base64.endsWith("==") ? 2 : 1) : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function isValidBase64(value: string): boolean {
  return inspectBase64(value, "attachment") !== undefined;
}

export type Base64Facts = {
  base64: string;
  decodedBytes: number;
  canonicalPadBits: boolean;
};

function base64DataValue(code: number): number {
  if (code >= 0x41 && code <= 0x5a) {
    return code - 0x41;
  }
  if (code >= 0x61 && code <= 0x7a) {
    return code - 0x61 + 26;
  }
  if (code >= 0x30 && code <= 0x39) {
    return code - 0x30 + 52;
  }
  return code === 0x2b ? 62 : code === 0x2f ? 63 : -1;
}

function isCanonicalBase64(value: string): boolean {
  if (
    typeof Buffer === "undefined" ||
    value.length <= CANONICAL_CHUNK_CHARS ||
    value.length % 4 !== 0
  ) {
    return false;
  }
  const padding = value.indexOf("=");
  if (padding !== -1 && padding < value.length - 2) {
    return false;
  }
  for (let start = 0; start < value.length; start += CANONICAL_CHUNK_CHARS) {
    const chunk = value.slice(start, start + CANONICAL_CHUNK_CHARS);
    if (Buffer.from(chunk, "base64").toString("base64") !== chunk) {
      return false;
    }
  }
  return true;
}

export function canonicalizeBase64(base64: string): string | undefined {
  const facts = inspectBase64(base64, "canonical");
  return facts?.canonicalPadBits ? facts.base64 : undefined;
}

export function inspectBase64(
  base64: string,
  dialect: "canonical" | "attachment",
): Base64Facts | undefined {
  if (dialect === "attachment" && (base64.length === 0 || base64.length % 4 !== 0)) {
    return undefined;
  }
  if (isCanonicalBase64(base64)) {
    return { base64, decodedBytes: estimateBase64DecodedBytes(base64), canonicalPadBits: true };
  }
  let out: Buffer | undefined;
  let outLen = 0;
  let padding = 0;
  let lastDataValue = 0;

  for (let i = 0; i < base64.length; i += 1) {
    const code = base64.charCodeAt(i);
    if (code <= 0x20) {
      if (dialect === "attachment") {
        return undefined;
      }
      if (out === undefined) {
        out = Buffer.allocUnsafe(base64.length - 1);
        for (let j = 0; j < i; j += 1) {
          out[j] = base64.charCodeAt(j);
        }
        outLen = i;
      }
      continue;
    }
    if (code === 0x3d) {
      padding += 1;
      if (padding > 2) {
        return undefined;
      }
    } else {
      const value = base64DataValue(code);
      if (padding > 0 || value < 0) {
        return undefined;
      }
      lastDataValue = value;
    }
    if (out !== undefined) {
      out[outLen] = code;
      outLen += 1;
    }
  }
  const cleanedLength = out === undefined ? base64.length : outLen;
  if (cleanedLength === 0) {
    return undefined;
  }
  const remainder = cleanedLength % 4;
  if (remainder !== 0 && (padding > 0 || remainder === 1)) {
    return undefined;
  }
  const effectivePadding = remainder === 0 ? padding : 4 - remainder;
  const padBitMask = effectivePadding === 2 ? 0x0f : effectivePadding === 1 ? 0x03 : 0;
  const cleaned = out === undefined ? base64 : out.subarray(0, outLen).toString("latin1");
  return {
    base64: remainder === 0 ? cleaned : cleaned + "=".repeat(4 - remainder),
    decodedBytes: Math.floor((cleanedLength * 3) / 4) - padding,
    canonicalPadBits: (lastDataValue & padBitMask) === 0,
  };
}
