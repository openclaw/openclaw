import { isUtf8 } from "node:buffer";
import { getFileExtension } from "@openclaw/media-core/mime";

export const GLB_MIME = "model/gltf-binary";
export const STL_MIME = "model/stl";
export const OBJ_MIME = "model/obj";
export const STEP_MIME = "model/step";
export const KICAD_PCB_MIME = "application/x-kicad-pcb";
export const KICAD_SCH_MIME = "application/x-kicad-schematic";

export const CAD_DOCUMENT_MIMES: ReadonlySet<string> = new Set([
  GLB_MIME,
  STL_MIME,
  OBJ_MIME,
  STEP_MIME,
  KICAD_PCB_MIME,
  KICAD_SCH_MIME,
]);

const CAD_EXTENSIONS = new Set([
  ".glb",
  ".stl",
  ".obj",
  ".step",
  ".stp",
  ".kicad_pcb",
  ".kicad_sch",
]);
const TEXT_CONTROL_BYTES = new Set([0x09, 0x0a, 0x0c, 0x0d]);
const GLTF_MAGIC = 0x46546c67;
const GLTF_JSON_CHUNK_TYPE = 0x4e4f534a;
const OBJ_STATEMENT_RE = /^(?:v[ntp]?|f|l|p|g|o|s|mtllib|usemtl)\s/m;

export function isCadFileName(fileName: string | undefined): boolean {
  return CAD_EXTENSIONS.has(getFileExtension(fileName) ?? "");
}

export function isCadDocumentMime(mime: string | undefined): boolean {
  return mime !== undefined && CAD_DOCUMENT_MIMES.has(mime);
}

function isCleanUtf8Text(bytes: Buffer): boolean {
  if (bytes.length === 0 || !isUtf8(bytes)) {
    return false;
  }
  return !bytes.some((byte) => byte === 0x7f || (byte < 0x20 && !TEXT_CONTROL_BYTES.has(byte)));
}

function isValidBinaryStl(bytes: Buffer): boolean {
  if (bytes.length < 84) {
    return false;
  }
  const triangles = bytes.readUInt32LE(80);
  return triangles > 0 && 84 + triangles * 50 === bytes.length;
}

function isValidGlb(bytes: Buffer): boolean {
  if (
    bytes.length < 28 ||
    bytes.readUInt32LE(0) !== GLTF_MAGIC ||
    bytes.readUInt32LE(4) !== 2 ||
    bytes.readUInt32LE(8) !== bytes.length
  ) {
    return false;
  }
  const jsonChunkLength = bytes.readUInt32LE(12);
  return (
    bytes.readUInt32LE(16) === GLTF_JSON_CHUNK_TYPE &&
    jsonChunkLength > 0 &&
    jsonChunkLength % 4 === 0 &&
    20 + jsonChunkLength <= bytes.length
  );
}

/**
 * Buffer-verified CAD, 3D, and KiCad admission for local outbound and managed attachments.
 */
export function confirmCadMime(fileName: string | undefined, bytes: Buffer): string | undefined {
  const ext = getFileExtension(fileName);
  if (!ext || !CAD_EXTENSIONS.has(ext) || bytes.length === 0) {
    return undefined;
  }
  if (ext === ".glb") {
    return isValidGlb(bytes) ? GLB_MIME : undefined;
  }
  if (ext === ".stl") {
    if (isValidBinaryStl(bytes)) {
      return STL_MIME;
    }
    if (!isCleanUtf8Text(bytes)) {
      return undefined;
    }
    const head = bytes.subarray(0, 256).toString("utf8");
    return /^\ufeff?\s*solid(?:\s|$)/iu.test(head) ? STL_MIME : undefined;
  }
  if (!isCleanUtf8Text(bytes)) {
    return undefined;
  }
  const head = bytes.subarray(0, 256).toString("utf8");
  if (ext === ".step" || ext === ".stp") {
    return /^\ufeff?\s*ISO-10303-21;/u.test(head) ? STEP_MIME : undefined;
  }
  if (ext === ".obj") {
    const sample = bytes.subarray(0, 4096).toString("utf8");
    return OBJ_STATEMENT_RE.test(sample) ? OBJ_MIME : undefined;
  }
  if (ext === ".kicad_pcb") {
    return /^\ufeff?\s*\(\s*kicad_pcb(?:\s|$)/u.test(head) ? KICAD_PCB_MIME : undefined;
  }
  if (ext === ".kicad_sch") {
    return /^\ufeff?\s*\(\s*kicad_sch(?:\s|$)/u.test(head) ? KICAD_SCH_MIME : undefined;
  }
  return undefined;
}
