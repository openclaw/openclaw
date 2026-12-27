import { sanitizeInlineImageDataUrl as sanitizeSharedInlineImageDataUrl } from "@openclaw/media-core/inline-image-data-url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ResponseInputImage } from "openai/resources/responses/responses.js";
import type { AiTransportHost } from "../host.js";

const IMAGE_OMITTED_TEXT = "omitted image payload: invalid inline image data";

type ImageSource = { mimeType: string; data: string };
type ImagePayload = ImageSource & {
  sanitized?: false | { mimeType: string; normalizedUrl?: string };
};
const sourceImages = new WeakMap<ImageSource, ImagePayload>();
const inputImages = new WeakMap<object, { url: string; payload: ImagePayload }>();
const sanitizedFrozenInputs = new WeakSet<object>();
const responsesInputOrigins = new WeakMap<object, WeakRef<object>>();

export function isSanitizedFrozenResponsesInput(value: object): boolean {
  return sanitizedFrozenInputs.has(value);
}

export function setResponsesInputOrigin(copy: object, origin: object): void {
  responsesInputOrigins.set(copy, new WeakRef(origin));
}

export function readResponsesInputOrigin(copy: object): object | undefined {
  return responsesInputOrigins.get(copy)?.deref();
}

export function buildResponsesInputImage(source: ImageSource): ResponseInputImage {
  const { mimeType, data } = source;
  let payload = sourceImages.get(source);
  if (!payload || payload.mimeType !== mimeType || payload.data !== data) {
    payload = { mimeType, data };
    sourceImages.set(source, payload);
  }
  const url = `data:${mimeType};base64,${data}`;
  const input: ResponseInputImage = { type: "input_image", detail: "auto", image_url: url };
  inputImages.set(input, { url, payload });
  return input;
}

function sanitizePreparedImage(payload: ImagePayload, url: string): string | undefined {
  if (payload.sanitized === undefined) {
    const normalizedUrl = sanitizeSharedInlineImageDataUrl(url);
    payload.sanitized = normalizedUrl
      ? {
          mimeType: normalizedUrl.slice(5, normalizedUrl.indexOf(";")),
          ...(normalizedUrl.slice(normalizedUrl.indexOf(",") + 1) === payload.data
            ? {}
            : { normalizedUrl }),
        }
      : false;
  }
  const sanitized = payload.sanitized;
  return sanitized
    ? (sanitized.normalizedUrl ??
        (sanitized.mimeType === payload.mimeType
          ? url
          : `data:${sanitized.mimeType};base64,${payload.data}`))
    : undefined;
}

function sanitizeValue(value: unknown, immutableData?: AiTransportHost["immutableData"]): unknown {
  if (value && typeof value === "object" && sanitizedFrozenInputs.has(value)) {
    return value;
  }
  if (!Array.isArray(value) && !isRecord(value)) {
    return value;
  }

  if (
    !Array.isArray(value) &&
    value.type === "input_image" &&
    typeof value.image_url === "string"
  ) {
    const url = value.image_url;
    const prepared = inputImages.get(value);
    const imageUrl =
      prepared?.url === url
        ? sanitizePreparedImage(prepared.payload, url)
        : sanitizeSharedInlineImageDataUrl(url);
    return imageUrl
      ? { ...value, image_url: imageUrl }
      : { type: "input_text", text: `[${IMAGE_OMITTED_TEXT}]` };
  }

  let unchanged = true;
  const sanitizeChild = (child: unknown) => {
    const sanitized = sanitizeValue(child, immutableData);
    unchanged &&= sanitized === child;
    return sanitized;
  };
  let next: unknown[] | Record<string, unknown>;
  if (Array.isArray(value)) {
    next = value.map(sanitizeChild);
  } else {
    const object: Record<string, unknown> = { ...value };
    for (const [key, child] of Object.entries(value)) {
      object[key] = sanitizeChild(child);
      unchanged &&= Object.hasOwn(object, key);
    }
    next = object;
  }
  if (unchanged && immutableData?.isDeeplyFrozenPlainData(value)) {
    sanitizedFrozenInputs.add(value);
    return value;
  }
  return next;
}

export function sanitizeResponsesImageInput(
  input: unknown[],
  immutableData?: AiTransportHost["immutableData"],
): unknown[] {
  return input.map((value) => {
    const sanitized = sanitizeValue(value, immutableData);
    if (
      sanitized !== value &&
      sanitized &&
      typeof sanitized === "object" &&
      value &&
      typeof value === "object"
    ) {
      const origin = responsesInputOrigins.get(value);
      if (origin) {
        responsesInputOrigins.set(sanitized, origin);
      }
    }
    return sanitized;
  });
}
