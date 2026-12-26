export class IsolatedCatalogLookupUnavailableError extends Error {
  constructor(
    readonly reason: "declined" | "runtime-unavailable",
    readonly remedy?: string,
  ) {
    super(reason);
  }
}
