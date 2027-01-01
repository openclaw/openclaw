import { classifyAttachmentBytes } from "@openclaw/media-core/attachment-classify";

export async function classifyReadAttachment(buffer: Buffer) {
  const binaryHeader = buffer[0] === 0xff || buffer.subarray(0, 512).includes(0);
  if (buffer.toString("latin1", 0, 3) === "ID3") {
    const version = buffer[3] ?? 0;
    if (
      !binaryHeader &&
      (buffer.length < 10 ||
        version < 2 ||
        version > 4 ||
        buffer[4] === 255 ||
        buffer.subarray(6, 10).some((byte) => byte >= 128))
    ) {
      return undefined;
    }
    return { class: "audio", mime: "audio/mpeg" } as const;
  }
  const attachment = await classifyAttachmentBytes({ buffer });
  if (attachment.class === "audio" && !binaryHeader) {
    return undefined;
  }
  return attachment;
}

function hasWaveData(buffer: Buffer) {
  const end = buffer.readUInt32LE(4) + 8;
  if (end > buffer.length) {
    return false;
  }
  let blockAlign = 0;
  let pcm = false;
  for (let offset = 12; offset + 8 <= end;) {
    const size = buffer.readUInt32LE(offset + 4);
    const chunk = buffer.toString("latin1", offset, offset + 4);
    if (offset + 8 + size > end) {
      return false;
    }
    if (chunk === "fmt " && size >= 16) {
      blockAlign = buffer.readUInt16LE(offset + 20);
      pcm = buffer.readUInt16LE(offset + 8) === 1;
      if (pcm) {
        const channels = buffer.readUInt16LE(offset + 10);
        const bits = buffer.readUInt16LE(offset + 22);
        if (blockAlign !== channels * Math.ceil(bits / 8)) {
          return false;
        }
      }
    }
    if (chunk === "data") {
      return blockAlign > 0 && size >= blockAlign && (!pcm || size % blockAlign === 0);
    }
    offset += 8 + size + (size & 1);
  }
  return false;
}

export async function hasAudioSamples(
  buffer: Buffer,
  mimeType: "audio/wav" | "audio/mpeg" | "audio/ogg",
) {
  const { parseBuffer } = await import("music-metadata");
  try {
    const { format } = await parseBuffer(
      buffer,
      { mimeType, size: buffer.length },
      { skipCovers: true, duration: mimeType !== "audio/wav" },
    );
    if (mimeType === "audio/ogg") {
      return format.container === "Ogg" && format.codec === "Opus" && (format.duration ?? 0) > 0;
    }
    if (mimeType === "audio/mpeg") {
      return format.codec?.endsWith("Layer 3") === true;
    }
    return (
      format.container === "WAVE" &&
      hasWaveData(buffer) &&
      Number.isFinite(format.numberOfSamples) &&
      (format.numberOfSamples ?? 0) >= 1 &&
      (format.sampleRate ?? 0) > 0 &&
      (format.numberOfChannels ?? 0) > 0
    );
  } catch {
    return false;
  }
}
