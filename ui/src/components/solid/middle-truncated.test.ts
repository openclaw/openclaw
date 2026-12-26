import { expect, it } from "vitest";
import { splitEnd } from "./middle-truncated.tsx";

it.each([
  ["node:studio-display-amber", "node:studio-d", "isplay-amber"],
  ["short", "", "short"],
  ["Studio 👩‍🚀calibration", "Studio ", "👩‍🚀calibration"],
  ["جهاز workstation12345", "جهاز workstation12345", ""],
  ["studio-display-جهاز", "studio-display-جهاز", ""],
  ["report-مبيعات-quarterly-final", "report-مبيعات-qua", "rterly-final"],
])("splits %s without breaking a character or right-to-left text", (value, head, tail) => {
  expect(splitEnd(value)).toEqual({ head, tail });
});
