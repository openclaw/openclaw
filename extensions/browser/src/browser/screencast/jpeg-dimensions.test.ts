import { describe, expect, it } from "vitest";
import { readJpegDimensions } from "./jpeg-dimensions.js";

function makeJpegWithSof(width: number, height: number, marker = 0xc0): Buffer {
  const buf = Buffer.alloc(2 + 2 + 4 + 2 + 11 + 2);
  let i = 0;
  buf[i++] = 0xff;
  buf[i++] = 0xd8;
  buf[i++] = 0xff;
  buf[i++] = 0xe0;
  buf.writeUInt16BE(4, i);
  i += 4;
  buf[i++] = 0xff;
  buf[i++] = marker;
  buf.writeUInt16BE(11, i);
  buf[i + 2] = 8;
  buf.writeUInt16BE(height, i + 3);
  buf.writeUInt16BE(width, i + 5);
  i += 11;
  buf[i++] = 0xff;
  buf[i] = 0xd9;
  return buf;
}

describe("readJpegDimensions", () => {
  it("parses baseline SOF0 and progressive SOF2 dimensions", () => {
    expect(readJpegDimensions(makeJpegWithSof(629, 971, 0xc0))).toEqual({
      width: 629,
      height: 971,
    });
    expect(readJpegDimensions(makeJpegWithSof(1258, 1942, 0xc2))).toEqual({
      width: 1258,
      height: 1942,
    });
  });

  it("returns undefined for non-JPEG, empty, or truncated buffers", () => {
    expect(readJpegDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
    expect(readJpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeUndefined();
    expect(readJpegDimensions(makeJpegWithSof(629, 971).subarray(0, 12))).toBeUndefined();
    expect(readJpegDimensions(makeJpegWithSof(0, 971))).toBeUndefined();
  });
});
