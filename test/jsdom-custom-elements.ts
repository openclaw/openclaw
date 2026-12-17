import {
  isRepoOwnedRegistrationStack,
  jsdomCustomElementDefinitions,
  type JsdomCustomElementDefinition,
} from "./jsdom-compat.mts";

export type CustomElementTracking = {
  registry: CustomElementRegistry;
  definitions: JsdomCustomElementDefinition[];
  repoOwnedTags: Set<string>;
};

export function trackCustomElementRegistry(
  registry: CustomElementRegistry,
): CustomElementTracking | undefined {
  const definitions = jsdomCustomElementDefinitions(registry);
  if (!definitions) {
    return undefined;
  }
  const tracking: CustomElementTracking = { registry, definitions, repoOwnedTags: new Set() };
  const define = registry.define.bind(registry);
  registry.define = (name, constructor, options) => {
    const stack = new Error().stack;
    if (isRepoOwnedRegistrationStack(stack)) {
      tracking.repoOwnedTags.add(name);
    }
    try {
      define(name, constructor, options);
    } catch (error) {
      console.error("[jsdom-custom-elements:registration-failed]", {
        tag: name.slice(0, 160),
        alreadyDefined: Boolean(registry.get(name)),
        trackedForCleanup: tracking.repoOwnedTags.has(name),
        stack: stack
          ?.split("\n")
          .slice(0, 8)
          .map((line) => line.slice(0, 400)),
      });
      throw error;
    }
  };
  return tracking;
}

export function dropRepoOwnedCustomElements(tracking: CustomElementTracking): void {
  if (tracking.repoOwnedTags.size === 0) {
    return;
  }
  const survivors = tracking.definitions.filter(
    (definition) => !tracking.repoOwnedTags.has(definition.name),
  );
  tracking.definitions.length = 0;
  tracking.definitions.push(...survivors);
  tracking.repoOwnedTags.clear();
}
