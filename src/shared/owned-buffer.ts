export function encodeOwnedBuffer(
  value: string,
  encoding: "utf8" | "utf16le" = "utf8",
): Buffer<ArrayBuffer> {
  const bytes = Buffer.allocUnsafeSlow(Buffer.byteLength(value, encoding));
  bytes.write(value, encoding);
  return bytes;
}

export function copyOwnedBuffer(value: Uint8Array): Buffer<ArrayBuffer> {
  const bytes = Buffer.allocUnsafeSlow(value.byteLength);
  bytes.set(value);
  return bytes;
}
