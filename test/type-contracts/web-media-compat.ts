import { expectTypeOf } from "vitest";
import type { pruneStaleTrustedGeneratedHtmlMarkers } from "../../src/media/web-media.js";

expectTypeOf<Parameters<typeof pruneStaleTrustedGeneratedHtmlMarkers>>().toEqualTypeOf<[]>();
expectTypeOf<ReturnType<typeof pruneStaleTrustedGeneratedHtmlMarkers>>().toEqualTypeOf<
  Promise<void>
>();
