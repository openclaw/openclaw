function text(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}
export function instant(...values: unknown[]) {
  for (const value of values) {
    if (typeof value !== "number" && typeof value !== "string") {
      continue;
    }
    const raw = String(value);
    const ms = /^\d{10}$/.test(raw)
      ? Number(value) * 1000
      : /^\d{13}$/.test(raw)
        ? Number(value)
        : Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) {
      return new Date(ms).toISOString();
    }
  }
  return "";
}

export function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
export type Machine = {
  id: string;
  slug: string;
  name: string;
  provider: string;
  state: string;
  target: string;
  machineClass: string;
  createdAt: string;
  expiresAt: string;
  environmentId?: string;
  attached?: boolean;
};
export function leaseView(row: unknown): Machine {
  if (!record(row)) {
    throw new Error("Invalid Crabbox inventory entry.");
  }
  const labels = record(row.labels) ? row.labels : {};
  const slug = text(row.slug, labels.slug);
  const id = text(labels.lease, row.leaseId, row.lease_id, row.id, slug);
  return {
    id,
    slug,
    name: text(row.name, labels.name),
    provider: text(row.provider, row.Provider, labels.provider),
    state: text(row.state, row.status, labels.state),
    target: text(row.target, labels.target, row.os),
    machineClass: text(
      row.class,
      row.machineClass,
      labels.class,
      record(row.server_type) ? row.server_type.name : undefined,
    ),
    createdAt: instant(row.createdAt, row.created_at, labels.created_at),
    expiresAt: instant(
      record(row.lifetimePolicy) ? row.lifetimePolicy.effectiveStopAt : undefined,
      row.expiresAt,
      row.expires_at,
      row.expiry,
      labels.expires_at,
      record(row.lifetimePolicy) ? row.lifetimePolicy.deadlineAt : undefined,
    ),
  };
}

export function scalar(value: unknown) {
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return String(value);
  }
  return "";
}
