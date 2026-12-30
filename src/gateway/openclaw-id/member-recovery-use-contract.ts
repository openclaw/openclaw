export type MemberRecoveryUse = {
  seq: number;
  accountId: string;
  memberName: string;
  deviceLabel: string;
  peerKey: string;
  peerFp: string;
  usedAt: number;
};
