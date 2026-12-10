import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";

export type PreparedOperatorModelPolicy = Readonly<{
  /** Ordered concrete choices for Default and automatic fallback; never a global catalog. */
  models: readonly ProviderModelRef[];
  /**
   * Compares resolved logical identities, preserving provider/auth routing. Set
   * `configuredDefault` only for a model the caller took from config, never from the request:
   * a policy without an allow list then admits it unless denied.
   */
  allows: (ref: ProviderModelRef & { configuredDefault?: boolean }) => boolean;
}>;
