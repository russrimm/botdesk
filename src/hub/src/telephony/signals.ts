/**
 * Small heuristics over what the other party said, used by the session. They only drive the call state and timers (hold
 * and silence limits); nothing here decides what the assistant says or does.
 */

/** Phrases a hold queue plays. A match marks the call as on hold. */
const HOLD_PATTERNS: RegExp[] = [
  /\b(?:please|kindly)\s+(?:continue\s+to\s+)?(?:hold|wait|stay\s+on\s+the\s+line|remain\s+on\s+the\s+line|stand\s+by)\b/i,
  /\b(?:stay|remain)\s+on\s+the\s+line\b/i,
  /\byour\s+call\s+is\s+(?:very\s+)?(?:important|valued)\b/i,
  /\b(?:thank\s+you\s+for\s+(?:holding|waiting|your\s+patience)|thanks\s+for\s+holding)\b/i,
  /\b(?:next\s+available|all\s+(?:of\s+)?our\s+(?:agents|representatives|specialists|associates|team\s+members)\s+are\s+(?:currently\s+)?(?:busy|assisting|helping))\b/i,
  /\b(?:estimated|expected|approximate)\s+wait\s+time\b/i,
  /\b(?:will\s+be\s+with\s+you\s+(?:shortly|momentarily)|someone\s+will\s+(?:be\s+with\s+you|answer)\s+(?:shortly|momentarily))\b/i,
  /\bone\s+moment\s+(?:please|while\s+i\s+(?:transfer|connect))\b/i,
  /\b(?:transferring|connecting)\s+you\b/i,
];

export function looksLikeHold(text: string): boolean {
  return HOLD_PATTERNS.some((pattern) => pattern.test(text));
}

/** What speech-to-text commonly invents from silence or music. It is not a person talking. */
const STOCK_NOISE = /^(?:thank\s+you\.?|thanks\.?|you\.?|bye\.?|okay\.?|ok\.?|yeah\.?|\.+|[♪♫\s]+|\[?(?:music|silence|noise|applause)\]?\.?)$/i;

/** Real speech from a person: at least three words that are not just stock noise. */
export function isMeaningfulSpeech(text: string): boolean {
  const clean = text.trim();
  if (STOCK_NOISE.test(clean)) return false;
  return clean.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length >= 3;
}
