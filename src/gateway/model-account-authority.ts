export type ModelAccountRole = { profileId: string; role: string | null };

export type ModelAccountConnectAction = {
  owner: string;
  assertCurrent: () => void;
};

export type ModelAccountConnectWorkerAction = ModelAccountConnectAction & {
  actorProfileId?: string;
  assertCurrent: (roles?: readonly ModelAccountRole[]) => void;
};

export type UserModelAccountSelection = ModelAccountConnectAction & { authProfileId: string };
