import type {
  FeatureClient,
  FeatureInput,
  FeatureOutput,
  FeatureRequestOptions,
} from "openclaw/plugin-sdk/feature-contract";
import { browserContract } from "./browser-contract.js";
import type { FullOutputContract } from "./contract.js";

type Client = FeatureClient<FullOutputContract>;
type Operation = keyof FullOutputContract["operations"];

export function viewingClient(
  base: Client,
  viewing: () => { agent?: string; defaultAgent?: string },
): Client {
  const invoke = async <K extends Operation>(
    operation: K,
    input: FeatureInput<FullOutputContract, K>,
    options?: FeatureRequestOptions,
  ): Promise<FeatureOutput<FullOutputContract, K>> => {
    const { agent, defaultAgent } = viewing();
    if (
      !agent ||
      agent === defaultAgent ||
      operation.startsWith("stores_") ||
      operation.startsWith("agent_")
    ) {
      return base.invoke(operation, input, options);
    }
    const proxy =
      browserContract.operations[operation].kind === "query" ? "agent_query" : "agent_action";
    // SAFETY: the proxy validates the inner output against operation K's own output schema.
    return (await base.invoke(proxy, { agent, operation, input }, options)) as FeatureOutput<
      FullOutputContract,
      K
    >;
  };
  return { ...base, invoke };
}
