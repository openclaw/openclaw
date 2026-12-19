import { it } from "vitest";
import { workboardTestConfig } from "./database-config.js";

export const sqliteOnly = it.skipIf(workboardTestConfig().database?.engine === "postgres");
