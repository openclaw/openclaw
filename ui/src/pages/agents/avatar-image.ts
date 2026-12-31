import { AVATAR_MAX_BYTES } from "../../../../src/shared/avatar-limits.js";
import type { ApplicationConfigCapability } from "../../app/config.ts";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import { assertUploadsEnabled } from "../../lib/uploads.ts";

const AVATAR_TARGET_SIZE = 96;
const AVATAR_EDITOR_MAX_DATA_URL_CHARS = 16_000;
const AVATAR_PNG_FALLBACK_SIZES = [AVATAR_TARGET_SIZE, 64, 48] as const;

export type AvatarDataUrlResult =
  | { ok: true; dataUrl: string }
  | { ok: false; reason: "unusable" | "too-detailed" };

const UNUSABLE: AvatarDataUrlResult = { ok: false, reason: "unusable" };
const TOO_DETAILED: AvatarDataUrlResult = { ok: false, reason: "too-detailed" };

function boundAvatarDataUrl(value: string | null): AvatarDataUrlResult {
  if (!value) {
    return UNUSABLE;
  }
  return value.length <= AVATAR_EDITOR_MAX_DATA_URL_CHARS
    ? { ok: true, dataUrl: value }
    : TOO_DETAILED;
}

function readFileAsDataUrl(
  file: File,
  config?: ApplicationConfigCapability,
): Promise<AvatarDataUrlResult> {
  assertUploadsEnabled(config);
  return readBlobAsDataUrl(file).then(boundAvatarDataUrl, () => UNUSABLE);
}

function fitsEditorBudget(value: string, mime: "image/jpeg" | "image/png"): boolean {
  return value.startsWith(`data:${mime}`) && value.length <= AVATAR_EDITOR_MAX_DATA_URL_CHARS;
}

function isOpaque(context: CanvasRenderingContext2D, width: number, height: number): boolean {
  const { data } = context.getImageData(0, 0, width, height);
  for (let index = 3; index < data.length; index += 4) {
    if (data[index] !== 255) {
      return false;
    }
  }
  return true;
}

export async function fileToAvatarDataUrl(
  file: File,
  config?: ApplicationConfigCapability,
): Promise<AvatarDataUrlResult> {
  assertUploadsEnabled(config);
  if (!file.type.startsWith("image/") || file.size > AVATAR_MAX_BYTES) {
    return UNUSABLE;
  }
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const result = imageToAvatarDataUrl(bitmap, bitmap.width, bitmap.height);
      return result.ok || result.reason === "too-detailed"
        ? result
        : await readFileAsDataUrl(file, config);
    } finally {
      bitmap.close();
    }
  } catch {
    return readFileAsDataUrl(file, config);
  }
}

export function imageToAvatarDataUrl(
  image: CanvasImageSource,
  width: number,
  height: number,
): AvatarDataUrlResult {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) {
    return UNUSABLE;
  }
  const draw = (edge: number) => {
    const scale = Math.min(1, edge / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  };
  draw(AVATAR_TARGET_SIZE);
  const webp = canvas.toDataURL("image/webp", 0.8);
  if (webp.startsWith("data:image/webp")) {
    return boundAvatarDataUrl(webp);
  }
  if (isOpaque(context, canvas.width, canvas.height)) {
    const jpeg = canvas.toDataURL("image/jpeg", 0.85);
    if (fitsEditorBudget(jpeg, "image/jpeg")) {
      return { ok: true, dataUrl: jpeg };
    }
  }
  for (const edge of AVATAR_PNG_FALLBACK_SIZES) {
    draw(edge);
    const png = canvas.toDataURL("image/png");
    if (fitsEditorBudget(png, "image/png")) {
      return { ok: true, dataUrl: png };
    }
  }
  return TOO_DETAILED;
}

export async function svgToAvatarDataUrl(svg: string): Promise<AvatarDataUrlResult> {
  const image = new Image();
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await image.decode();
  return imageToAvatarDataUrl(image, image.naturalWidth, image.naturalHeight);
}
