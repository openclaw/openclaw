import { main } from "./check.mts";

await main([...process.argv.slice(2), "--timed"]);
