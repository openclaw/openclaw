import { readMissingScopeError } from "@openclaw/gateway-client/browser";
import type {
  FsDirEntry,
  FsListDirResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { isMissingFolderError } from "./folder-validation.ts";
import { isAbsolutePath } from "./path.ts";
import {
  matchesListedDirectory,
  resolvePlaceBrowserView,
  splitBrowserDraft,
} from "./place-browser-view.ts";

registerNewSessionSetupEnglish();

export const PICKER_INPUT_DEBOUNCE_MS = 300;

export class PlaceBrowserState {
  listing: FsListDirResult | null = null;
  draft = "";
  loading = false;
  readCompletion: Promise<string | null> | null = null;
  error: string | null = null;
  activeIndex = -1;
  private requestedDirectory?: string;
  private token = 0;
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor(
    private readonly listDirectory: (path?: string) => Promise<FsListDirResult>,
    private readonly changed: () => void,
    private readonly onListing?: (listing: FsListDirResult) => void,
  ) {}

  navigate(path: string | undefined, mode: "initial" | "navigation" = "navigation"): Promise<void> {
    this.cancelPending();
    this.draft = path ?? "";
    this.activeIndex = -1;
    this.error = null;
    this.loading = true;
    const completion = this.load(path, mode, this.token);
    this.readCompletion = completion;
    this.changed();
    return completion.then(() => {});
  }

  setDraft(value: string) {
    this.cancelPending();
    this.draft = value;
    this.activeIndex = -1;
    this.error = null;
    const split = splitBrowserDraft(value.trim());
    this.loading = Boolean(split && !this.draftInLoadedDirectory());
    if (split && this.loading) {
      const requestId = this.token;
      this.readCompletion = new Promise((resolve) => {
        this.timer = globalThis.setTimeout(() => {
          this.timer = undefined;
          void this.load(split.directory, "typing", requestId).then(resolve);
        }, PICKER_INPUT_DEBOUNCE_MS);
      });
    }
    this.changed();
  }

  draftInLoadedDirectory(): boolean {
    if (!this.listing) {
      return false;
    }
    const draft = this.draft.trim();
    const split = splitBrowserDraft(draft);
    return (
      !split ||
      matchesListedDirectory(draft, this.listing.path, this.requestedDirectory) ||
      matchesListedDirectory(split.directory, this.listing.path, this.requestedDirectory)
    );
  }

  moveHighlight(delta: 1 | -1) {
    const count = this.view().entries.length;
    if (count === 0) {
      return;
    }
    this.activeIndex =
      this.activeIndex < 0
        ? delta === 1
          ? 0
          : count - 1
        : (this.activeIndex + delta + count) % count;
    this.changed();
  }

  highlightedEntry(): FsDirEntry | undefined {
    return this.view().entries[this.activeIndex];
  }

  completeHighlighted(): boolean {
    const entry = this.highlightedEntry() ?? this.view().entries[0];
    if (!entry || this.draft.trim() === entry.path) {
      return false;
    }
    this.setDraft(entry.path);
    return true;
  }

  async activate(): Promise<void> {
    const path = this.usablePath();
    if (path === null) {
      return;
    }
    await this.navigate(this.highlightedEntry()?.path ?? (path || undefined));
  }

  usablePath(): string | null {
    const draft = this.draft.trim();
    return !draft || isAbsolutePath(draft) ? draft : null;
  }

  reset() {
    this.cancelPending();
    this.listing = null;
    this.requestedDirectory = undefined;
    this.draft = "";
    this.loading = false;
    this.error = null;
    this.activeIndex = -1;
  }

  view() {
    const draft = this.draft.trim();
    return resolvePlaceBrowserView({
      listing: this.listing,
      requestedDirectory: this.requestedDirectory,
      draft,
      loading: this.loading,
    });
  }

  private cancelPending() {
    this.token += 1;
    globalThis.clearTimeout(this.timer);
    this.timer = undefined;
    this.readCompletion = null;
  }

  private async load(
    path: string | undefined,
    mode: "initial" | "navigation" | "typing",
    requestId: number,
  ): Promise<string | null> {
    const draftAtRequest = this.draft;
    try {
      const listing = await this.listDirectory(path);
      if (requestId !== this.token) {
        return null;
      }
      this.listing = listing;
      this.requestedDirectory = path;
      if (mode !== "typing" && this.draft === draftAtRequest) {
        this.draft = listing.path;
      }
      this.activeIndex = -1;
      this.onListing?.(listing);
    } catch (error) {
      if (requestId !== this.token) {
        return null;
      }
      if (mode === "initial" && path && isMissingFolderError(error)) {
        this.draft = "";
        return await this.load(undefined, "navigation", requestId);
      } else if (mode !== "typing") {
        const missingScope = readMissingScopeError(error)?.missingScope;
        return missingScope === "operator.admin"
          ? t("newSession.browseRequiresAdmin")
          : missingScope === "operator.write"
            ? t("newSession.browseRequiresWrite")
            : missingScope === "operator.read"
              ? t("newSession.browseRequiresRead")
              : missingScope
                ? t("newSession.browseAccessDenied")
                : t("newSession.browserLoadFailed");
      }
    } finally {
      if (requestId === this.token) {
        this.loading = false;
        this.changed();
      }
    }
    return null;
  }
}
