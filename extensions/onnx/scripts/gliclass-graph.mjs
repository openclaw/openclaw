import { createHash } from "node:crypto";

const CHUNK_BYTES = 1024 * 1024;

async function readInto(file, buffer, position) {
  for (let offset = 0; offset < buffer.length;) {
    const { bytesRead } = await file.read(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesRead === 0) {
      throw new Error("Checkpoint ended before its declared tensor range.");
    }
    offset += bytesRead;
  }
}

async function writeAndHash(file, data, hash) {
  for (let offset = 0; offset < data.length;) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset);
    if (bytesWritten === 0) {
      throw new Error("Could not write the ONNX graph.");
    }
    offset += bytesWritten;
  }
  hash.update(data);
}

async function copyTensor(input, output, start, size, hash) {
  const block = Buffer.alloc(Math.min(CHUNK_BYTES, size));
  for (let offset = 0; offset < size; offset += block.length) {
    const chunk = block.subarray(0, Math.min(block.length, size - offset));
    await readInto(input, chunk, start + offset);
    await writeAndHash(output, chunk, hash);
  }
}

async function transposeTensor(input, output, start, size, shape, hash) {
  const [rows, columns] = shape;
  if (shape.length !== 2 || rows * columns * 4 !== size) {
    throw new Error("The pinned ONNX graph requires an F32 matrix.");
  }
  const source = Buffer.alloc(size);
  const result = Buffer.alloc(size);
  await readInto(input, source, start);
  const from = new Uint32Array(source.buffer, source.byteOffset, size / 4);
  const to = new Uint32Array(result.buffer, result.byteOffset, size / 4);
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      to[column * rows + row] = from[row * columns + column];
    }
  }
  await writeAndHash(output, result, hash);
}

// The caller verifies the complete checkpoint before opening its private output.
// A template contains graph framing and named weight slots in output byte order.
export async function writePinnedGraph(input, output, template) {
  const prefix = Buffer.alloc(8);
  await readInto(input, prefix, 0);
  const headerSize = Number(prefix.readBigUInt64LE());
  const { size: sourceSize } = await input.stat();
  if (
    !Number.isSafeInteger(headerSize) ||
    headerSize < 1 ||
    headerSize > 128 * 1024 ||
    headerSize + 8 > sourceSize
  ) {
    throw new Error("Invalid pinned safetensors header.");
  }
  const header = Buffer.alloc(headerSize);
  await readInto(input, header, 8);
  const tensors = JSON.parse(header.toString("utf8"));
  const dataStart = 8 + headerSize;
  const literals = Buffer.from(template.literals, "base64");
  const hash = createHash("sha256");
  let outputPosition = 0;
  let literalPosition = 0;
  for (const slot of template.slots) {
    const gap = slot.offset - outputPosition;
    const tensor = Object.hasOwn(tensors, slot.tensor) ? tensors[slot.tensor] : undefined;
    if (
      !Number.isSafeInteger(gap) ||
      gap < 0 ||
      gap > literals.length - literalPosition ||
      tensor?.dtype !== "F32"
    ) {
      throw new Error("The checkpoint and ONNX template have incompatible tensor slots.");
    }
    const [start, end] = tensor.data_offsets;
    const size = end - start;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end > sourceSize - dataStart ||
      size <= 0 ||
      size !== slot.size
    ) {
      throw new Error(`Invalid checkpoint range for ${slot.tensor}.`);
    }
    await writeAndHash(output, literals.subarray(literalPosition, literalPosition + gap), hash);
    literalPosition += gap;
    if (slot.transform === "copy") {
      await copyTensor(input, output, dataStart + start, size, hash);
    } else if (slot.transform === "transpose") {
      await transposeTensor(input, output, dataStart + start, size, tensor.shape, hash);
    } else {
      throw new Error(`Unsupported ONNX weight transform for ${slot.tensor}.`);
    }
    outputPosition = slot.offset + size;
  }
  await writeAndHash(output, literals.subarray(literalPosition), hash);
  const sha256 = hash.digest("hex");
  if (
    outputPosition + literals.length - literalPosition !== template.size ||
    sha256 !== template.sha256
  ) {
    throw new Error("Reconstructed ONNX graph failed its recorded size or SHA256 check.");
  }
  return { name: "model.onnx", size: template.size, sha256 };
}
