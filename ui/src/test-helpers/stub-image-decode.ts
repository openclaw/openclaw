import { vi } from "vitest";

export function stubImageDecodeFailure(): void {
  const NativeImage = Image;
  vi.stubGlobal("Image", function (...size: ConstructorParameters<typeof Image>) {
    return Object.assign(new NativeImage(...size), {
      async decode() {
        throw new DOMException("Image could not be decoded", "EncodingError");
      },
    });
  });
}
