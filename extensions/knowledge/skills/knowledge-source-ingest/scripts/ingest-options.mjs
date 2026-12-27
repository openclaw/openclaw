export function resolveTimeoutMs(key, fallbackMs) {
  try {
    const value = JSON.parse(process.env.OPENCLAW_TIMEOUTS ?? "{}")?.[key];
    if (Number.isSafeInteger(value) && value > 0 && value <= 2_147_000_000) {
      return value;
    }
  } catch {}
  return fallbackMs;
}

export function parseIngestOptions(argv, repeatedName) {
  const options = new Map();
  const repeated = [];
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) {
      throw new Error("Arguments must be --name value pairs");
    }
    const name = argv[index].slice(2);
    if (name === repeatedName) {
      repeated.push(argv[index + 1]);
    } else {
      options.set(name, argv[index + 1]);
    }
  }
  return {
    options,
    repeated,
    need: (name) => {
      const value = options.get(name);
      if (!value) {
        throw new Error("--" + name + " is required");
      }
      return value;
    },
  };
}
