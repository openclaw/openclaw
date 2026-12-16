/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderPresentation } from "../../../components/provider-icon-data.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { SubagentModel } from "./chat-subagent-model.tsx";

const presentations = vi.hoisted(() => new Map<string, ProviderPresentation>());
vi.mock("../../../lib/reactive/provider-presentation.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/reactive/provider-presentation.tsx")>()),
  useProviderPresentation: () => (provider: string) => presentations.get(provider),
}));

afterEach(() => {
  presentations.clear();
  cleanupSolid();
});

// What a sighted user reads: the chip without its screen-reader-only text.
const visibleName = (container: HTMLElement) => {
  const chip = container.querySelector(".chat-subagents__model")!.cloneNode(true) as HTMLElement;
  chip.querySelectorAll(".sr-only").forEach((node) => node.remove());
  return chip.textContent;
};

it("drops the family word beside the provider's own mark", () => {
  const { container } = mountSolid(() => (
    <SubagentModel label="GPT-6.2 Astra" compactLabel="6.2 Astra" provider="openai" />
  ));
  expect(visibleName(container)).toBe("6.2 Astra");
  expect(container.querySelector(".sr-only")?.textContent).toBe("GPT-6.2 Astra");
});

it("keeps the full name beside configured provider artwork", () => {
  presentations.set("openai", { providerIcon: { source: "builtin", name: "server" } });
  const { container } = mountSolid(() => (
    <SubagentModel label="GPT-6.2 Astra" compactLabel="6.2 Astra" provider="openai" />
  ));
  expect(visibleName(container)).toBe("GPT-6.2 Astra");
});
