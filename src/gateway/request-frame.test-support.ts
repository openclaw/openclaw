export const gatewayRequest = <P>(id: string, method: string, params: P) => ({
  type: "req" as const,
  id,
  method,
  params,
});

export const gatewayHandlerRequest = <P>(method: string, params: P) => ({
  req: gatewayRequest(method, method, params),
  params,
});
