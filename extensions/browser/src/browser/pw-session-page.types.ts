export type PlaywrightOwnedPage = {
  targetId: string;
  title: string;
  url: string;
  type: string;
  close: () => Promise<void>;
  isCurrent: () => boolean;
};
