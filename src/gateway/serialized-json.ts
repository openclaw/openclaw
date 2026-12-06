import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { encodeOwnedBuffer } from "../shared/owned-buffer.js";

const serializedArrays = new WeakMap<
  readonly unknown[],
  { rows?: readonly string[]; bytes?: Uint8Array; retainedBytes: number }
>();
/** Owned immutable segments; only transports that require contiguous bytes materialize them. */
export class SerializedGatewayFrame {
  readonly byteLength: number;
  #buffer?: Buffer;

  constructor(readonly segments: readonly Uint8Array[]) {
    this.byteLength = segments.reduce((sum, bytes) => sum + bytes.byteLength, 0);
  }

  toBuffer(): Buffer {
    if (!this.#buffer) {
      const bytes = Buffer.allocUnsafeSlow(this.byteLength);
      let offset = 0;
      for (const segment of this.segments) {
        bytes.set(segment, offset);
        offset += segment.byteLength;
      }
      this.#buffer = bytes;
    }
    return this.#buffer;
  }

  toString(): string {
    return this.toBuffer().toString("utf8");
  }
}

/** Own the optional payload field, including JSON omission, before socket fanout. */
export class SerializedJsonPayload {
  readonly bytes: Uint8Array;

  constructor(payload: unknown) {
    const frame = serializeGatewayFrame({ type: "res", payload });
    const bytes = typeof frame === "string" ? encodeOwnedBuffer(frame) : frame.toBuffer();
    this.bytes = bytes.subarray('{"type":"res"'.length, -1);
  }

  toJSON(): unknown {
    if (this.bytes.byteLength === 0) {
      return undefined;
    }
    return JSON.parse(
      Buffer.from(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength)
        .subarray(',"payload":'.length)
        .toString("utf8"),
    );
  }
}

/** A response field measured from the same JSON the transport will send. */
export class SerializedJsonField {
  constructor(
    readonly json: string,
    readonly value: unknown,
  ) {}

  toJSON(): unknown {
    return this.value;
  }
}

/** Retain immutable row encodings; conditional replies may never send the full array. */
export function registerSerializedJsonArray<T>(
  values: readonly T[],
  encodedRows: readonly string[],
  utf8Bytes = encodedRows.reduce((bytes, row) => bytes + Buffer.byteLength(row), 0),
): readonly T[] {
  serializedArrays.set(values, {
    rows: encodedRows,
    // Reserve eventual UTF-8 bytes plus string references, without building an unused buffer.
    retainedBytes: utf8Bytes + encodedRows.length * 8 + 2 + Math.max(0, encodedRows.length - 1),
  });
  return values;
}

export function serializedJsonArrayBytes(values: readonly unknown[]): number {
  return serializedArrays.get(values)?.retainedBytes ?? 0;
}

function serializedField(value: unknown): string | Uint8Array | readonly Uint8Array[] | undefined {
  if (value instanceof SerializedJsonArray) {
    return value.segments;
  }
  if (value instanceof SerializedJsonField) {
    return value.json;
  }
  const encoded = Array.isArray(value) ? serializedArrays.get(value) : undefined;
  if (encoded?.rows) {
    const bytes = Buffer.allocUnsafeSlow(encoded.retainedBytes - encoded.rows.length * 8);
    let offset = 1;
    bytes[0] = 91;
    for (let index = 0; index < encoded.rows.length; index++) {
      if (index > 0) {
        bytes[offset++] = 44;
      }
      offset += bytes.write(encoded.rows[index]!, offset);
    }
    bytes[offset] = 93;
    encoded.bytes = bytes;
    encoded.rows = undefined;
  }
  return encoded?.bytes;
}

/** Worker-produced ranges into the exact encoded page, never a policy decision. */
export type SerializedJsonArrayIndex = {
  byteLength: number;
  rowCount: number;
  ranges: number[];
};

/** The history worker owns these already-validated JSON array bytes. */
export class SerializedJsonArray extends SerializedGatewayFrame {
  constructor(
    bytes: Uint8Array | readonly Uint8Array[],
    readonly rowIndex?: SerializedJsonArrayIndex,
  ) {
    super(bytes instanceof Uint8Array ? [bytes] : bytes);
  }

  get bytes(): Uint8Array {
    return this.segments.length === 1 ? this.segments[0]! : this.toBuffer();
  }

  mapIndexedRows(project: (value: unknown) => unknown): SerializedJsonArray | unknown[] {
    const index = this.rowIndex;
    const bytes = this.bytes;
    let previousOffset = 0;
    // Old workers have no index. Reject malformed ranges before projecting any row.
    if (
      !index ||
      index.byteLength !== bytes.byteLength ||
      !Number.isSafeInteger(index.rowCount) ||
      index.rowCount < 0 ||
      index.rowCount > bytes.byteLength ||
      !Array.isArray(index.ranges) ||
      index.ranges.length % 2 !== 0 ||
      index.ranges.length / 2 > index.rowCount ||
      !index.ranges.every((offset) => {
        const valid =
          Number.isSafeInteger(offset) && offset > previousOffset && offset < bytes.byteLength;
        previousOffset = offset;
        return valid;
      })
    ) {
      return this.materialize().map(project);
    }
    // When every row is indexed, one parse/encode avoids per-row Buffer overhead.
    if (index.rowCount > 0 && index.ranges.length === index.rowCount * 2) {
      const rows = this.materialize();
      const projected = rows.map(project);
      return projected.every((row, i) => row === rows[i])
        ? this
        : new SerializedJsonArray(encodeOwnedBuffer(JSON.stringify(projected)));
    }
    const chunks: Uint8Array[] = [];
    let cursor = 0;
    for (let i = 0; i < index.ranges.length; i += 2) {
      const start = index.ranges[i]!;
      const end = index.ranges[i + 1]!;
      let row: unknown;
      try {
        row = JSON.parse(
          Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString("utf8"),
        );
      } catch {
        return this.materialize().map(project);
      }
      const projected = project(row);
      if (projected !== row) {
        chunks.push(
          bytes.subarray(cursor, start),
          encodeOwnedBuffer(JSON.stringify(projected) ?? "null"),
        );
        cursor = end;
      }
    }
    if (chunks.length === 0) {
      return this;
    }
    chunks.push(bytes.subarray(cursor));
    return new SerializedJsonArray(chunks);
  }

  materialize(): unknown[] {
    const { bytes } = this;
    const value: unknown = JSON.parse(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"),
    );
    if (!Array.isArray(value)) {
      throw new TypeError("Serialized history JSON must contain an array");
    }
    return value;
  }

  toJSON(): unknown[] {
    return this.materialize();
  }
}

function fieldJson(key: string, value: unknown): string {
  // The wrapper preserves toJSON's field name and ordinary undefined omission.
  return JSON.stringify({ [key]: value }).slice(1, -1);
}

export function serializeGatewayFrame(value: unknown): string | SerializedGatewayFrame {
  const frame = asOptionalRecord(value);
  const sharedPayload = frame?.type === "res" ? frame.payload : undefined;
  if (
    frame &&
    sharedPayload instanceof SerializedJsonPayload &&
    typeof frame.toJSON !== "function"
  ) {
    const envelope = Object.fromEntries(Object.entries(frame).filter(([key]) => key !== "payload"));
    return new SerializedGatewayFrame([
      Buffer.from(JSON.stringify(envelope).slice(0, -1)),
      sharedPayload.bytes,
      Buffer.from("}"),
    ]);
  }
  const payload = frame?.type === "res" ? asOptionalRecord(frame.payload) : undefined;
  // Subscription admission nests the same list response one level below payload.
  const list = payload && asOptionalRecord(Object.getOwnPropertyDescriptor(payload, "list")?.value);
  const initialHistory = payload && asOptionalRecord(payload.initialHistory);
  const history = initialHistory && asOptionalRecord(initialHistory.payload);
  const fieldOwner = [payload, list, history].find(
    (record) =>
      record &&
      typeof record.toJSON !== "function" &&
      Object.keys(record).some((key) =>
        serializedField(Object.getOwnPropertyDescriptor(record, key)?.value),
      ),
  );
  if (
    !frame ||
    !payload ||
    typeof frame.toJSON === "function" ||
    typeof payload.toJSON === "function" ||
    !fieldOwner
  ) {
    return JSON.stringify(value);
  }
  const chunks: Uint8Array[] = [];
  let json = "";
  const appendObject = (record: Record<string, unknown>): void => {
    json += "{";
    let separator = "";
    for (const key of Object.keys(record)) {
      const field = record[key];
      const raw = record === fieldOwner ? serializedField(field) : undefined;
      const nestedPayload =
        field === payload
          ? payload
          : field === initialHistory
            ? initialHistory
            : field === fieldOwner
              ? fieldOwner
              : undefined;
      const encoded = raw || nestedPayload ? `${JSON.stringify(key)}:` : fieldJson(key, field);
      if (!encoded) {
        continue;
      }
      json += `${separator}${encoded}`;
      separator = ",";
      if (typeof raw === "string") {
        json += raw;
      } else if (raw) {
        chunks.push(Buffer.from(json));
        if (raw instanceof Uint8Array) {
          chunks.push(raw);
        } else {
          chunks.push(...raw);
        }
        json = "";
      } else if (nestedPayload) {
        appendObject(nestedPayload);
      }
    }
    json += "}";
  };
  appendObject(frame);
  chunks.push(Buffer.from(json));
  return new SerializedGatewayFrame(chunks);
}
