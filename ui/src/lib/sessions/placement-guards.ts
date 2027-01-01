import type { GatewaySessionRow } from "../../api/types.ts";

export const expectedPlacement = (
  row: Pick<
    GatewaySessionRow,
    "sidebarRoot" | "sidebarParentHidden" | "sidebarParentKey" | "updatedAt" | "category"
  >,
) => ({
  expectedSidebarRoot: row.sidebarRoot === true,
  expectedSidebarParentKey:
    row.sidebarParentHidden && row.updatedAt != null
      ? { hiddenAt: row.updatedAt }
      : (row.sidebarParentKey ?? null),
  expectedCategory: row.category ?? null,
});

export const expectedSessionPlacement = (
  row: Parameters<typeof expectedPlacement>[0] & Pick<GatewaySessionRow, "archived">,
) => ({ ...expectedPlacement(row), expectedArchived: row.archived === true });

export const keepsThreadOnGroupChange = (row: {
  category?: string | null;
  sidebarParentHidden?: boolean;
  sidebarParentKey?: string;
}) => Boolean(row.category && (row.sidebarParentKey || row.sidebarParentHidden));

export const isPlacementExpectation = (field: string) =>
  field === "expectedSidebarRoot" ||
  field === "expectedSidebarParentKey" ||
  field === "expectedArchived" ||
  field === "expectedCategory";
