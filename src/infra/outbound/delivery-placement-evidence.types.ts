export type DeliveryPlacementEvidence = Readonly<{
  channels: readonly string[];
  targets: readonly string[];
  threads: readonly string[];
  invalid: boolean;
}>;
