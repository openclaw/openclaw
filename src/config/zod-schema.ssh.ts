import { z } from "zod";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";

export const ExecMachineNameSchema = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u)
  .refine((name) => name === name.trim() && !isBlockedObjectKey(name));
