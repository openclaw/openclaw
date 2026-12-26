import { afterEach, expect, it } from "vitest";
import { cleanupSolid, mountSolid } from "../test-helpers/mount-solid.ts";
import { OptionCard } from "./option-card.tsx";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
});

it.each(["ltr", "rtl"] as const)(
  "aligns choice labels and descriptions to the %s reading direction",
  (direction) => {
    const previousDirection = document.documentElement.dir;
    document.documentElement.dir = direction;
    try {
      const view = mountSolid(() => (
        <OptionCard
          props={{
            question: "Choose one",
            options: [
              { value: "one", label: "Continue", description: "Keep the current setup." },
              { value: "two", label: "Skip" },
            ],
          }}
        />
      ));
      const choice = view.getAllByRole("radio")[0]!;
      const label = choice.querySelector("strong")!;
      const description = choice.querySelector(".option-card__description")!;

      expect(getComputedStyle(choice).textAlign).toBe("start");
      expect(getComputedStyle(label).textAlign).toBe("start");
      expect(getComputedStyle(description).textAlign).toBe("start");
    } finally {
      document.documentElement.dir = previousDirection;
    }
  },
);
