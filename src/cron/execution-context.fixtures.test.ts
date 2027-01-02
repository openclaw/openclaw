import { describe, expect, it } from "vitest";
import fixtureData from "./execution-context.fixtures.json" with { type: "json" };
import {
  replayScheduledContextFixture,
  type ScheduledContextFixture,
} from "./execution-context.fixtures.test-support.js";

const fixtures = fixtureData as ScheduledContextFixture[];

describe("scheduled execution context on stored job shapes", () => {
  it("covers the stored shapes", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  it.each(fixtures.map((fixture) => [fixture.job.name, fixture] as const))(
    "%s keeps its pinned decisions",
    (_name, fixture) => {
      expect(replayScheduledContextFixture(fixture)).toEqual(fixture.expected);
    },
  );
});
