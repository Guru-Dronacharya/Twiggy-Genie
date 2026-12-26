const DEVANAGARI_RE = /[\u0900-\u097F]/;

/**
 * Unambiguous Roman-script Hinglish markers (grammar, pronouns, verbs,
 * constraints). Deliberately excludes Indian dish/ingredient names like
 * "paneer", "tikka", "biryani", "dosa", "jain", etc. so English queries with
 * Indian food names stay English.
 */
const STRONG_HINGLISH_RE =
  /\b(?:haan|haanji|hanji|nahi|chahiye|batao|dikhao|mangwao|mangwana|shakahari|mansahari|mungfali|moongfali|singdana|doodh|dudh|anda|ande|machli|machhli|jhinga|gehu|gehun|karo|dijiye|mujhe|mera|meri|kuch|koi|andar|mein|zyada|thoda|jaldi|ruko|theek|accha|achha|kya|kaun|kitna|kitne|bina|wala|wali|wale|hai|hain|kar\s+do|bata\s+do|bhej\s+do|de\s+do|le\s+lo)\b/i;

const LIGHT_HINGLISH_RE = /\b(?:aur|ke|ka|ki|se|tak|kam|abhi|par|khana)\b/gi;

/**
 * Detect whether a user message is written in Hinglish (Devanagari or Romanized
 * Hindi-English mix) vs standard English (even with Indian dish names).
 */
export function isHinglishMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (DEVANAGARI_RE.test(trimmed)) return true;
  if (STRONG_HINGLISH_RE.test(trimmed)) return true;
  const lightMatches = trimmed.match(LIGHT_HINGLISH_RE);
  return (lightMatches?.length ?? 0) >= 2;
}
