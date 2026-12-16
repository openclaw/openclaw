import { formatUiError } from "../../lib/format-error.ts";
import type { DraftGatewayState } from "./draft-gateway-state.ts";
import type {
  DraftCloudProfileSelection,
  DraftPlaceCallbacks,
  DraftPlaceSnapshot,
} from "./draft-place-contract.ts";
import { environmentCloudDisabledReason } from "./hosted-environments.ts";

export type SuggestedProfileAdoption = {
  completion: Promise<void>;
  retired: Promise<void>;
  isCurrent: () => boolean;
  reportError: (error: unknown) => void;
};

export type SuggestedProfileSelection = { os?: string; machine?: string };

export class DraftSuggestedCloudProfile {
  private adoption: PromiseWithResolvers<void> | null = null;

  constructor(
    private readonly gateway: DraftGatewayState,
    private readonly place: DraftCloudProfileSelection,
    private readonly read: () => DraftPlaceSnapshot,
    private readonly callbacks: DraftPlaceCallbacks,
  ) {}

  get pending(): boolean {
    return this.adoption !== null;
  }

  cancel() {
    this.adoption?.resolve();
    this.adoption = null;
  }

  canSelect(profileId: string): boolean {
    const snapshot = this.read();
    const profile = this.gateway.cloudProfiles.find((candidate) => candidate.id === profileId);
    return (
      !snapshot.submitting &&
      !snapshot.pendingPlacementSessionKey &&
      !this.place.requiredPlacement &&
      profile !== undefined &&
      !environmentCloudDisabledReason(this.place.modelControl, profile)
    );
  }

  async adopt(
    id: string,
    selection: SuggestedProfileSelection,
    afterSelect?: (profileId: string) => void,
    onStarted?: (request: SuggestedProfileAdoption) => void,
  ) {
    const snapshot = this.read();
    if (
      this.pending ||
      snapshot.submitting ||
      snapshot.pendingPlacementSessionKey ||
      this.place.requiredPlacement ||
      !this.place.isAdmin() ||
      !this.gateway.suggestedProfiles.some(
        (suggestion) => suggestion.id === id && !suggestion.unavailableReason,
      ) ||
      environmentCloudDisabledReason(this.place.modelControl)
    ) {
      return;
    }
    const adoption = Promise.withResolvers<void>();
    this.adoption = adoption;
    this.callbacks.onError(null);
    this.callbacks.changed();
    const completion = this.settle(adoption, id, selection, afterSelect);
    onStarted?.({
      completion,
      retired: adoption.promise,
      isCurrent: () => this.adoption === adoption,
      reportError: (error) => {
        if (this.adoption === adoption) {
          this.callbacks.onError(formatUiError(error));
          this.callbacks.changed();
        }
      },
    });
    return completion;
  }

  private async settle(
    adoption: PromiseWithResolvers<void>,
    id: string,
    selection: SuggestedProfileSelection,
    afterSelect?: (profileId: string) => void,
  ) {
    try {
      const profileId = await this.gateway.adoptSuggestedProfile(id, selection);
      if (this.adoption === adoption && profileId) {
        this.place.selectCloudProfile(profileId);
        afterSelect?.(profileId);
      }
    } catch (error) {
      if (this.adoption === adoption) {
        this.callbacks.onError(formatUiError(error));
      }
    } finally {
      if (this.adoption === adoption) {
        this.cancel();
        this.callbacks.changed();
      }
    }
  }
}
