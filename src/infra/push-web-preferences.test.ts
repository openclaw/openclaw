import { describe, expect, it } from "vitest";
import {
  isWebPushQuietHours,
  normalizeWebPushDevicePreferences,
  normalizeWebPushNotificationPreferences,
  resolveEffectiveWebPushPreferences,
  webPushAgentAllowed,
  webPushCategoryEnabled,
  webPushDeviceCategoryMayNotify,
} from "./push-web-preferences.js";

describe("Web Push notification preferences", () => {
  it("keeps new attention categories opt-in while preserving approval and security notifications", () => {
    const preferences = normalizeWebPushNotificationPreferences(undefined);
    expect(preferences.categories).toEqual({
      approvalRequested: true,
      agentFinished: false,
      agentQuestion: false,
      humanMentioned: false,
      scheduledTaskFinished: false,
      scheduledTaskFailed: false,
      accountSecurity: true,
    });
    const normalizedLegacy = normalizeWebPushNotificationPreferences({
      categories: { approvalRequested: false },
    });
    expect(normalizedLegacy.categories.accountSecurity).toBe(true);
    expect(normalizedLegacy.categories.scheduledTaskFinished).toBe(false);

    const savedOptIn = normalizeWebPushNotificationPreferences({
      categories: { scheduledTaskFinished: true },
    });
    const preservedOnOlderWrite = normalizeWebPushNotificationPreferences(
      {
        categories: {
          approvalRequested: true,
          agentFinished: false,
          agentQuestion: false,
          scheduledTaskFailed: false,
        },
        detailLevel: "identified",
      },
      savedOptIn,
    );
    expect(preservedOnOlderWrite.categories.scheduledTaskFinished).toBe(true);
    expect(preservedOnOlderWrite.detailLevel).toBe("identified");
    const explicitDisable = normalizeWebPushNotificationPreferences(
      {
        categories: {
          approvalRequested: true,
          agentFinished: false,
          agentQuestion: false,
          scheduledTaskFinished: false,
          scheduledTaskFailed: false,
        },
      },
      savedOptIn,
    );
    expect(explicitDisable.categories.scheduledTaskFinished).toBe(false);
  });

  it("applies per-device overrides without changing user defaults", () => {
    const defaults = normalizeWebPushNotificationPreferences(undefined);
    const user = {
      ...defaults,
      categories: {
        ...defaults.categories,
        agentQuestion: true,
      },
      detailLevel: "identified" as const,
    };
    const effective = resolveEffectiveWebPushPreferences({
      user,
      device: {
        enabled: true,
        label: "Slot 1",
        categories: {
          agentQuestion: false,
          scheduledTaskFinished: true,
          scheduledTaskFailed: true,
          humanMentioned: true,
        },
      },
    });

    expect(effective.label).toBe("Slot 1");
    expect(effective.detailLevel).toBe("identified");
    expect(webPushCategoryEnabled(effective, "agent-question")).toBe(false);
    expect(webPushCategoryEnabled(effective, "scheduled-task-finished")).toBe(true);
    expect(webPushCategoryEnabled(effective, "scheduled-task-failed")).toBe(true);
    expect(webPushCategoryEnabled(effective, "human-mentioned")).toBe(true);
    expect(user.categories.agentQuestion).toBe(true);
    expect(user.categories.scheduledTaskFinished).toBe(false);
    expect(user.categories.humanMentioned).toBe(false);
    expect(
      webPushDeviceCategoryMayNotify(
        { enabled: true, label: "" },
        "scheduled-task-finished",
        false,
      ),
    ).toBe(false);
    expect(
      webPushDeviceCategoryMayNotify(
        { enabled: true, label: "", categories: { scheduledTaskFinished: true } },
        "scheduled-task-finished",
        false,
      ),
    ).toBe(true);
  });

  it("handles overnight quiet hours in the configured time zone", () => {
    const defaults = normalizeWebPushNotificationPreferences(undefined);
    const effective = resolveEffectiveWebPushPreferences({
      user: {
        ...defaults,
        quietHours: {
          enabled: true,
          startMinute: 22 * 60,
          endMinute: 7 * 60,
          timeZone: "America/Chicago",
        },
      },
    });
    expect(isWebPushQuietHours(effective, Date.parse("2026-08-28T04:30:00Z"))).toBe(true);
    expect(isWebPushQuietHours(effective, Date.parse("2026-08-28T18:00:00Z"))).toBe(false);
  });

  it("normalizes device labels and agent allowlists", () => {
    const device = normalizeWebPushDevicePreferences({
      enabled: true,
      label: "  Production  ",
      agentIds: ["main", "main", "research"],
    });
    const effective = resolveEffectiveWebPushPreferences({ device });
    expect(device.label).toBe("Production");
    expect(effective.agentIds).toEqual(["main", "research"]);
    expect(webPushAgentAllowed(effective, "main")).toBe(true);
    expect(webPushAgentAllowed(effective, "other")).toBe(false);
  });

  it("preserves omitted browser scheduledTaskFinished overrides and clears them on explicit null", () => {
    const savedOptOut = normalizeWebPushDevicePreferences({
      enabled: true,
      label: "Laptop",
      categories: { scheduledTaskFinished: false },
    });
    expect(
      normalizeWebPushDevicePreferences({ enabled: true, label: "Work Laptop" }, savedOptOut),
    ).toEqual({
      enabled: true,
      label: "Work Laptop",
      categories: { scheduledTaskFinished: false },
    });
    expect(
      normalizeWebPushDevicePreferences(
        { enabled: true, label: "Work Laptop", categories: { agentFinished: true } },
        savedOptOut,
      ),
    ).toEqual({
      enabled: true,
      label: "Work Laptop",
      categories: { agentFinished: true, scheduledTaskFinished: false },
    });
    expect(
      normalizeWebPushDevicePreferences(
        { enabled: true, label: "Work Laptop", categories: { scheduledTaskFinished: null } },
        savedOptOut,
      ),
    ).toEqual({
      enabled: true,
      label: "Work Laptop",
    });

    const savedOptIn = normalizeWebPushDevicePreferences({
      enabled: true,
      label: "Phone",
      categories: { scheduledTaskFinished: true },
    });
    expect(
      normalizeWebPushDevicePreferences({ enabled: true, label: "My Phone" }, savedOptIn),
    ).toEqual({
      enabled: true,
      label: "My Phone",
      categories: { scheduledTaskFinished: true },
    });
    expect(
      normalizeWebPushDevicePreferences(
        { enabled: true, label: "My Phone", categories: { scheduledTaskFinished: null } },
        savedOptIn,
      ),
    ).toEqual({
      enabled: true,
      label: "My Phone",
    });
  });
});
