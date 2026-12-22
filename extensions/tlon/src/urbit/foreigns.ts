export type Foreigns = Record<
  string,
  {
    invites: Array<{ from: string; valid: boolean }>;
    progress: "ask" | "join" | "watch" | "done" | "error" | null;
  }
>;

export type DmInvite = { ship: string };
