export class SkillResourceDeliveryLimitError extends Error {
  readonly failurePresentation = {
    title: "Too many skill resources are selected.",
    description: "Select fewer skills, then try again.",
    requiresUserAction: true as const,
  };

  constructor() {
    super(
      "Selected skill resources exceed the worker delivery limit (8 MiB). Select fewer skills before retrying.",
    );
    this.name = "SkillResourceDeliveryLimitError";
  }
}
