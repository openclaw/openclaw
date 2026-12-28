export const automationChannelRecovery = {
  why: "This automation has no recorded creator channel. Chat access alone can't renew its original Gateway authorization.",
  nextStep:
    'To run under the channel account, pause the original on the Automations page. Then recreate it in the original chat with the same tools and toolsAllowMode set to "exact".',
} as const;

export const automationChannelGuidance = `${automationChannelRecovery.why} ${automationChannelRecovery.nextStep}`;
