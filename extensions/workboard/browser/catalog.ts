import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isWorkboardReadRefused,
  type GatewayBrowserClient,
  type WorkboardReadAccess,
} from "./api/gateway.ts";
import type { WorkboardCapability } from "./lib/workboard/capability.ts";
import { normalizeWorkboardChange } from "./lib/workboard/change-payload.ts";
import { normalizeCardsPayload } from "./lib/workboard/normalization.ts";
import { getWorkboardState, invalidateWorkboardLoads } from "./lib/workboard/runtime.ts";
import { WORKBOARD_CHANGED_EVENT, type WorkboardBoardSummary } from "./lib/workboard/types.ts";

const RETRY_MS = 2_000;

export class WorkboardCatalog {
  private client: GatewayBrowserClient | null = null;
  private access: WorkboardReadAccess = null;
  private refused = false;
  private disposed = false;
  private retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private load: Promise<boolean> | null = null;
  private pending = false;
  private generation = 0;
  private lastChange: ReturnType<typeof normalizeWorkboardChange> = null;

  constructor(
    private readonly onBoards: (boards: readonly WorkboardBoardSummary[]) => void,
    private readonly host: WorkboardCapability,
  ) {}

  sync(client: GatewayBrowserClient, access: WorkboardReadAccess): void {
    if (this.disposed || (this.access === access && (!access || this.client === client))) {
      return;
    }
    this.invalidate();
    this.clearRetry();
    this.refused = false;
    this.access = access;
    if (!access) {
      return;
    }
    if (this.client !== client) {
      this.client = client;
      this.host.clearCatalog();
      this.publishCatalog([], false);
    }
    this.ensureAndRecover();
  }

  handleGatewayEvent(event: string, payload?: unknown): void {
    if (event !== WORKBOARD_CHANGED_EVENT || !this.access || !this.client) {
      return;
    }
    const change = normalizeWorkboardChange(payload);
    if (
      change &&
      this.lastChange?.epoch === change.epoch &&
      (change.revision <= this.lastChange.revision ||
        (change.cardsRevision !== undefined &&
          change.cardsRevision === this.lastChange.cardsRevision))
    ) {
      return;
    }
    this.lastChange = change;
    this.ensureAndRecover();
  }

  refresh(): void {
    this.invalidate();
    this.ensureAndRecover();
  }

  removeBoard(id: string): void {
    this.invalidate();
    const state = getWorkboardState(this.host);
    state.boards = state.boards.filter((board) => board.id !== id);
    this.publishCatalog(state.boards, this.host.boardsReady, id);
    this.ensureAndRecover();
  }

  dispose(): void {
    this.disposed = true;
    this.clearRetry();
    this.invalidate();
    this.host.clearCatalog();
  }

  private ensureAndRecover(): void {
    const client = this.client;
    if (this.disposed || this.refused || !client || !this.access) {
      return;
    }
    const generation = this.generation;
    void this.ensure(client).then((loaded) => {
      if (this.disposed || generation !== this.generation) {
        return;
      }
      if (loaded || this.refused) {
        this.clearRetry();
        return;
      }
      if (this.retryTimer === null) {
        this.retryTimer = globalThis.setTimeout(() => {
          this.retryTimer = null;
          this.ensureAndRecover();
        }, RETRY_MS);
      }
    });
  }

  private async ensure(client: GatewayBrowserClient): Promise<boolean> {
    if (this.load) {
      this.pending = true;
      return this.load;
    }
    const generation = this.generation;
    const load = Promise.resolve().then(async () => {
      try {
        do {
          if (generation !== this.generation) {
            return false;
          }
          this.pending = false;
          const payload = await client.request("workboard.boards.list", {});
          if (
            generation !== this.generation ||
            !isRecord(payload) ||
            !Array.isArray(payload.boards)
          ) {
            return false;
          }
          const { boards } = normalizeCardsPayload({ boards: payload.boards });
          getWorkboardState(this.host).boards = boards;
          this.publishCatalog(boards, true);
        } while (this.pending);
        return true;
      } catch (error) {
        if (generation === this.generation) {
          this.refused = isWorkboardReadRefused(error, "workboard.boards.list");
        }
        return false;
      } finally {
        if (this.load === load) {
          this.load = null;
        }
      }
    });
    this.load = load;
    return load;
  }

  private invalidate(): void {
    this.generation += 1;
    this.load = null;
    this.pending = false;
    this.lastChange = null;
    invalidateWorkboardLoads(this.host);
  }

  private publishCatalog(
    boards: WorkboardBoardSummary[],
    ready: boolean,
    deletedBoardId?: string,
  ): void {
    this.host.setBoardsReady(ready);
    this.host.notify(deletedBoardId);
    this.onBoards(boards);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      globalThis.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
