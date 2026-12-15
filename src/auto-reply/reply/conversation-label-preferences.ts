// Dashboard limits are caller-owned preferences, not part of the SDK label request.
const dashboardPreference = Symbol("openclaw.dashboardLabelPreference");

export const dashboardLabelPreferences = Object.freeze({ [dashboardPreference]: true });

export function hasDashboardLabelPreferences(request: object): boolean {
  return dashboardPreference in request && request[dashboardPreference] === true;
}
