export const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "and",
  "or",
  "is",
  "are",
  "be",
  "by",
  "at",
  "from",
  "as",
  "it",
  "its",
  "this",
  "that",
  "my",
  "me",
  "i",
  "into",
  "about",
  "some",
  "any",
  "do",
  "does",
  "can",
  "how",
  "what",
]);

export const SYNONYMS: Record<string, readonly string[]> = {
  open: ["new", "create", "launch", "start", "navigate"],
  new: ["open", "create"],
  create: ["new", "open"],
  web: ["browser", "url", "http", "site"],
  browser: ["web", "chrome", "page"],
  page: ["tab"],
  tab: ["page"],
  close: ["delete", "remove", "stop"],
  delete: ["remove", "close"],
  remove: ["delete", "close"],
  find: ["search", "list", "query"],
  search: ["find", "list", "query"],
  show: ["get", "read", "view", "list"],
  status: ["state", "health", "resource"],
  log: ["output", "console"],
  screenshot: ["snapshot", "capture", "image"],
  snapshot: ["screenshot", "capture"],
  capture: ["screenshot", "snapshot"],
  image: ["screenshot"],
  click: ["press", "tap"],
  type: ["fill", "input", "write"],
};

/** Splits text into lowercase alphanumeric tokens, also splitting camelCase boundaries. */
export function tokenize(text: string): string[] {
  const withCamelSplit = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return withCamelSplit
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Lightweight English suffix stemmer. */
export function stem(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("es") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
  return token;
}

/** Returns synonyms for a token or its stem. */
export function getSynonyms(term: string): readonly string[] {
  return SYNONYMS[term] ?? SYNONYMS[stem(term)] ?? [];
}
