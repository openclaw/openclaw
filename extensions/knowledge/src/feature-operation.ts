import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import { assertCallerCurrent } from "./access.js";
import type { Stores } from "./stores.js";

const operations = new WeakMap<
  FeatureInvocationContext,
  { stores: Stores; assertEffect: () => void }
>();

export async function withKnowledgeOperation<T>(
  stores: Stores,
  context: FeatureInvocationContext,
  work: (context: FeatureInvocationContext, assertEffect: () => void) => Promise<T>,
): Promise<T> {
  if (context.source !== "session-action") {
    return work(context, () => {});
  }
  const inherited = operations.get(context);
  if (inherited?.stores === stores) {
    return work(context, inherited.assertEffect);
  }
  const assertActive = stores.admitOperation();
  const admittedContext: FeatureInvocationContext = {
    ...context,
    action: {
      ...context.action,
      ...(context.action.client
        ? { client: { ...context.action.client, assertCurrent: assertActive } }
        : {}),
    },
  };
  let effectAttempted = false;
  const assertEffect = () => {
    effectAttempted = true;
    assertCallerCurrent(context);
  };
  operations.set(admittedContext, { stores, assertEffect });
  try {
    const result = await work(admittedContext, assertEffect);
    if (!effectAttempted) {
      assertEffect();
    }
    return result;
  } catch (error) {
    if (!effectAttempted) {
      assertEffect();
    }
    throw error;
  } finally {
    operations.delete(admittedContext);
  }
}
