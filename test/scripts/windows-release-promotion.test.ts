import { describe, it } from "vitest";
import {
  runWindowsPromotionCase,
  windowsPromotionCases,
} from "./test-support/windows-release-promotion.mjs";

describe("Windows release promotion", () => {
  it.skipIf(process.platform === "win32").each(windowsPromotionCases)(
    "%s",
    (label, scenario, uploads, refusal) => {
      runWindowsPromotionCase([label, scenario, uploads, refusal]);
    },
  );
});
