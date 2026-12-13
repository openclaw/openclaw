// Matrix tests cover location plugin behavior.
import { describe, expect, it } from "vitest";
import { resolveMatrixLocation } from "./location.js";
import { EventType } from "./types.js";

describe("resolveMatrixLocation", () => {
  it.each([
    { encoded: "%31%30", accuracy: 10 },
    { encoded: "%zz", accuracy: undefined },
  ])("preserves coordinates with accuracy parameter $encoded", ({ encoded, accuracy }) => {
    const result = resolveMatrixLocation({
      eventType: EventType.Location,
      content: { msgtype: EventType.Location, geo_uri: `geo:1.5,2.5;u=${encoded}` },
    });
    expect(result?.context).toMatchObject({ LocationLat: 1.5, LocationLon: 2.5 });
    expect(result?.context.LocationAccuracy).toBe(accuracy);
  });
});
