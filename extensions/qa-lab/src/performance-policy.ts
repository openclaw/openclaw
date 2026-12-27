export const QA_PERFORMANCE_SCENARIO_LIMITS = {
  "fresh-install": {
    gatewayReadyMs: 30000,
    statusMs: 10000,
    pluginsListMs: 10000,
    modelsListMs: 20000,
    peakRssMb: {
      baselineByNodeMajor: {
        "22": 735,
        "24": 1070,
        "25": 1060,
      },
      maxRegressionPercent: 10,
      absoluteCeilingMb: 1200,
    },
  },
  "gateway-performance": {
    coldReadyMs: 30000,
    warmReadyMs: 15000,
    peakRssMb: {
      baselineByNodeMajor: {
        "22": 735,
        "24": 1070,
        "25": 1060,
      },
      maxRegressionPercent: 10,
      absoluteCeilingMb: 1200,
    },
    eventLoopMaxMs: 500,
    postReadyHealthP95Ms: 1000,
  },
  "bundled-plugin-startup": {
    gatewayReadyMs: 30000,
    pluginsListMs: 10000,
  },
  "agent-cold-warm-message": {
    gatewayReadyMs: 30000,
    coldAgentTurnMs: 45000,
    warmAgentTurnMs: 15000,
    coldWarmDeltaMs: 30000,
    preProviderMs: 10000,
    coldPreProviderMs: 10000,
    warmPreProviderMs: 10000,
    providerFinalMs: 3000,
    statusMs: 10000,
    peakRssMb: 1150,
  },
} as const;

export const QA_PERFORMANCE_PROFILE_LIMITS = {
  smoke: {
    roles: {},
    surfaces: {},
  },
  diagnostic: {
    roles: {
      gateway: {
        peakRssMb: 1000,
        maxCpuPercent: 350,
      },
      "command-tree": {
        peakRssMb: 1400,
        maxCpuPercent: 450,
      },
      "agent-cli": {
        peakRssMb: 1200,
        maxCpuPercent: 350,
      },
    },
    surfaces: {
      "agent-cli-local-turn": {
        thresholds: {
          coldAgentTurnMs: 60000,
          warmAgentTurnMs: 15000,
          coldPreProviderMs: 15000,
          providerFinalMs: 3000,
        },
      },
      "gateway-performance": {
        thresholds: {
          gatewayReadyMs: 60000,
          postReadyHealthP95Ms: 1000,
          peakRssMb: 1000,
        },
      },
    },
  },
  soak: {
    roles: {},
    surfaces: {},
  },
  release: {
    roles: {
      gateway: {
        peakRssMb: 900,
        maxCpuPercent: 300,
      },
      "command-tree": {
        peakRssMb: 1200,
        maxCpuPercent: 400,
      },
      "agent-cli": {
        peakRssMb: 1100,
        maxCpuPercent: 350,
      },
      "plugin-cli": {
        peakRssMb: 650,
        maxCpuPercent: 250,
      },
      "model-cli": {
        peakRssMb: 650,
        maxCpuPercent: 250,
      },
    },
    surfaces: {
      "fresh-install": {
        roleThresholds: {
          gateway: {
            maxCpuPercent: 345,
          },
        },
      },
      "agent-cli-local-turn": {
        thresholds: {
          coldAgentTurnMs: 45000,
          warmAgentTurnMs: 15000,
          coldPreProviderMs: 10000,
          warmPreProviderMs: 2500,
          providerFinalMs: 3000,
        },
      },
    },
  },
} as const;

export const QA_PERFORMANCE_SURFACE_LIMITS = {
  "fresh-install": {
    thresholds: {
      gatewayReadyMs: 30000,
      statusMs: 10000,
      peakRssMb: {
        baselineByNodeMajor: {
          "22": 735,
          "24": 1070,
          "25": 1060,
        },
        maxRegressionPercent: 10,
        absoluteCeilingMb: 1200,
      },
    },
    roleThresholds: {
      gateway: {
        peakRssMb: {
          baselineByNodeMajor: {
            "22": 735,
            "24": 1070,
            "25": 1060,
          },
          maxRegressionPercent: 10,
          absoluteCeilingMb: 1200,
        },
        maxCpuPercent: 250,
      },
      "status-cli": {
        peakRssMb: 900,
        maxCpuPercent: 200,
      },
      "plugin-cli": {
        peakRssMb: 900,
        maxCpuPercent: 250,
      },
      "model-cli": {
        peakRssMb: 700,
        maxCpuPercent: 250,
      },
    },
  },
  "gateway-performance": {
    thresholds: {
      coldReadyMs: 30000,
      warmReadyMs: 15000,
      peakRssMb: {
        baselineByNodeMajor: {
          "22": 735,
          "24": 1070,
          "25": 1060,
        },
        maxRegressionPercent: 10,
        absoluteCeilingMb: 1200,
      },
      postReadyHealthP95Ms: 1000,
    },
    roleThresholds: {
      gateway: {
        peakRssMb: {
          baselineByNodeMajor: {
            "22": 735,
            "24": 1070,
            "25": 1060,
          },
          maxRegressionPercent: 10,
          absoluteCeilingMb: 1200,
        },
        maxCpuPercent: 340,
      },
      "gateway-tree": {
        peakRssMb: 1440,
        maxCpuPercent: 360,
      },
      "status-cli": {
        peakRssMb: 900,
        maxCpuPercent: 200,
      },
      "plugin-cli": {
        peakRssMb: 950,
        maxCpuPercent: 250,
      },
    },
  },
  "bundled-plugin-startup": {
    thresholds: {
      gatewayReadyMs: 30000,
    },
    roleThresholds: {
      gateway: {
        peakRssMb: {
          baselineByNodeMajor: {
            "22": 730,
            "24": 1085,
            "25": 1065,
          },
          maxRegressionPercent: 10,
          absoluteCeilingMb: 1200,
        },
        maxCpuPercent: 360,
      },
      "plugin-cli": {
        peakRssMb: 900,
        maxCpuPercent: 250,
      },
    },
  },
  "agent-cli-local-turn": {
    thresholds: {
      coldAgentTurnMs: 45000,
      warmAgentTurnMs: 15000,
      coldWarmDeltaMs: 30000,
      preProviderMs: 10000,
      providerFinalMs: 3000,
      peakRssMb: 1150,
      postReadyHealthP95Ms: 1000,
    },
    roleThresholds: {
      gateway: {
        peakRssMb: 700,
        maxCpuPercent: 250,
      },
      "agent-cli": {
        peakRssMb: 1150,
        maxCpuPercent: 300,
      },
    },
  },
} as const;
