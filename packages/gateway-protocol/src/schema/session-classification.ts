import type { Static } from "typebox";
import { NonEmptyString } from "./primitives.js";

export const SessionClassificationSchema = NonEmptyString;

export const SessionPeerKindSchema = NonEmptyString;

export type SessionClassification = Static<typeof SessionClassificationSchema>;
export type SessionPeerKind = Static<typeof SessionPeerKindSchema>;
