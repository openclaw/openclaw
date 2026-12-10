import { readImageProbeFromHeader, type ImageMetadata, type ImageProbe } from "rastermill";

export function resolveDisplayImageMetadata(probe: ImageProbe | null): ImageMetadata | null {
  if (!probe) {
    return null;
  }
  // Rastermill reports encoded axes; orientations 5-8 swap the displayed axes.
  if (probe.orientation && probe.orientation >= 5 && probe.orientation <= 8) {
    return { width: probe.height, height: probe.width };
  }
  return { width: probe.width, height: probe.height };
}

export function readImageMetadataFromPrefix(buffer: Buffer): ImageMetadata | null {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buffer.length && buffer[offset] === 0xff) {
      const marker = buffer[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xda || marker === 0xd9) {
        return readImageMetadataFromHeader(buffer);
      }
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) {
        break;
      }
      offset += 2 + length;
    }
    return null;
  }
  return readImageMetadataFromHeader(buffer);
}

/** Reads display dimensions from image header bytes without invoking a full image decode. */
export function readImageMetadataFromHeader(buffer: Buffer): ImageMetadata | null {
  return resolveDisplayImageMetadata(readImageProbeFromHeader(buffer));
}
