import { expect, it, vi } from "vitest";
import {
  disposeConfigFormFixture,
  renderAnalyzedFormFixture,
} from "../test-helpers/config-form-fixtures.tsx";
import { analyzeConfigSchema } from "./config-form.analyze.ts";

const schema = {
  type: "object",
  properties: {
    meta: {
      type: "object",
      properties: {
        lastTouchedVersion: { type: "string" },
        migrations: { type: "object", properties: { webhookListeners: { type: "boolean" } } },
      },
    },
    gateway: {
      type: "object",
      properties: {
        controlUi: {
          type: "object",
          properties: {
            dangerouslyDisableDeviceAuth: { type: "boolean" },
            enabled: { type: "boolean" },
          },
        },
      },
    },
  },
};
const uiHints = {
  meta: { advanced: false },
  gateway: { advanced: false },
  "meta.lastTouchedVersion": { label: "Last Touched Version", readOnly: true },
  "meta.migrations": { readOnly: true },
  "gateway.controlUi.dangerouslyDisableDeviceAuth": {
    label: "Disable Device Auth",
    help: "Deprecated; run openclaw doctor --fix to migrate and remove it.",
    deprecated: true,
  },
  "gateway.controlUi.enabled": { label: "Serve Control UI" },
};

function render(value: Record<string, unknown>) {
  const container = document.body.appendChild(document.createElement("div"));
  renderAnalyzedFormFixture(container, analyzeConfigSchema(schema), {
    value,
    uiHints,
    onPatch: vi.fn(),
  });
  return container;
}

it("renders read-only hinted values without letting users edit them", async () => {
  const container = render({
    meta: { lastTouchedVersion: "2026.11.1", migrations: { webhookListeners: true } },
  });
  try {
    const text = container.querySelector<HTMLInputElement>("input[type=text]")!;
    expect(text.value).toBe("2026.11.1");
    expect(text.disabled).toBe(true);
    const migrations = [...container.querySelectorAll("details.cfg-object")].find((element) =>
      element.textContent?.startsWith("Migrations"),
    ) as HTMLDetailsElement;
    migrations.open = true;
    await vi.waitFor(() => expect(migrations.querySelector("input")).not.toBeNull());
    expect(migrations.querySelector<HTMLInputElement>("input")!.disabled).toBe(true);
  } finally {
    disposeConfigFormFixture(container);
    container.remove();
  }
});

it.each([
  [undefined, false],
  [true, true],
])("shows a deprecated field only while it is set (%s)", (value, shown) => {
  const container = render({ gateway: { controlUi: { dangerouslyDisableDeviceAuth: value } } });
  try {
    expect(container.textContent?.toLowerCase().includes("disable device auth")).toBe(shown);
    expect(container.textContent?.includes("Deprecated; run openclaw doctor --fix")).toBe(shown);
  } finally {
    disposeConfigFormFixture(container);
    container.remove();
  }
});
