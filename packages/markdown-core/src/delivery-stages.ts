type DeliveryStages<T> = {
  minimax: T;
  modelTokens: T;
  memories: T;
  xml: T;
  trace?: T;
  legacy: T;
  plain: T;
  downgraded: T;
};

export function orderDeliveryStages<T>(stages: DeliveryStages<T>): T[] {
  return [
    stages.minimax,
    stages.modelTokens,
    stages.memories,
    stages.xml,
    ...(stages.trace === undefined ? [] : [stages.trace]),
    stages.legacy,
    stages.plain,
    stages.downgraded,
  ];
}
