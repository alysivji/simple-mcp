import { getSynonyms, STOP_WORDS, stem, tokenize } from "./text.js";
import type { RankedMatch, SearchStrategy, ToolDocument } from "./types.js";

function scoreTermInTokens(
  term: string,
  termStem: string,
  synonyms: readonly string[],
  tokens: string[],
  stems: string[],
  weights: { exact: number; prefix: number; synonym: number },
): number {
  let best = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? "";
    const tokStem = stems[i] ?? "";
    if (tok === term) {
      return weights.exact;
    }
    if (tokStem === termStem || (term.length >= 3 && tok.startsWith(term))) {
      best = Math.max(best, weights.prefix);
    }
  }
  if (best > 0 || synonyms.length === 0) return best;
  for (const syn of synonyms) {
    const synStem = stem(syn);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === syn || stems[i] === synStem) {
        return weights.synonym;
      }
    }
  }
  return 0;
}

/**
 * Baseline keyword search strategy preserving the original simple-mcp ranking
 * algorithm: field weights, stemming, synonyms, exact-name boosting, and query coverage.
 */
export class KeywordSearchStrategy implements SearchStrategy {
  readonly name = "keyword";

  rank(documents: readonly ToolDocument[], normalizedQuery: string): RankedMatch[] {
    if (!normalizedQuery) return [];

    const allTokens = tokenize(normalizedQuery);
    const filtered = allTokens.filter((t) => !STOP_WORDS.has(t));
    const terms = filtered.length > 0 ? filtered : allTokens;
    if (terms.length === 0) return [];

    const termData = terms.map((term) => ({
      term,
      termStem: stem(term),
      synonyms: getSynonyms(term),
    }));

    const matches: RankedMatch[] = [];

    for (const doc of documents) {
      const fullNameLower = doc.id.toLowerCase();
      const toolNameLower = doc.toolName.toLowerCase();

      let nameBonus = 0;
      if (fullNameLower === normalizedQuery) {
        nameBonus = 1000;
      } else if (toolNameLower === normalizedQuery) {
        nameBonus = 800;
      } else if (fullNameLower.includes(normalizedQuery)) {
        nameBonus = 200;
      }

      const toolTokens = tokenize(doc.toolName);
      const toolStems = toolTokens.map(stem);
      const serverTokens = tokenize(doc.server);
      const serverStems = serverTokens.map(stem);
      const descTokens = tokenize(doc.description);
      const descStems = descTokens.map(stem);
      const serverDescTokens = tokenize(doc.serverDescription);
      const serverDescStems = serverDescTokens.map(stem);
      const paramNameTokens = tokenize(doc.parameterNames);
      const paramNameStems = paramNameTokens.map(stem);
      const paramDescTokens = tokenize(doc.parameterDescriptions);
      const paramDescStems = paramDescTokens.map(stem);

      let termScoreSum = 0;
      let matchedTerms = 0;

      for (const { term, termStem, synonyms } of termData) {
        const sTool = scoreTermInTokens(term, termStem, synonyms, toolTokens, toolStems, {
          exact: 30,
          prefix: 20,
          synonym: 14,
        });
        const sServer = scoreTermInTokens(term, termStem, synonyms, serverTokens, serverStems, {
          exact: 20,
          prefix: 14,
          synonym: 10,
        });
        const sDesc = scoreTermInTokens(term, termStem, synonyms, descTokens, descStems, {
          exact: 12,
          prefix: 8,
          synonym: 5,
        });
        const sParamName = scoreTermInTokens(
          term,
          termStem,
          synonyms,
          paramNameTokens,
          paramNameStems,
          {
            exact: 8,
            prefix: 5,
            synonym: 3,
          },
        );
        const sServerDesc = scoreTermInTokens(
          term,
          termStem,
          synonyms,
          serverDescTokens,
          serverDescStems,
          {
            exact: 6,
            prefix: 4,
            synonym: 3,
          },
        );
        const sParamDesc = scoreTermInTokens(
          term,
          termStem,
          synonyms,
          paramDescTokens,
          paramDescStems,
          {
            exact: 5,
            prefix: 3,
            synonym: 2,
          },
        );

        const bestForTerm = Math.max(sTool, sServer, sDesc, sParamName, sServerDesc, sParamDesc);
        if (bestForTerm > 0) {
          matchedTerms++;
          const secondary =
            sTool + sServer + sDesc + sParamName + sServerDesc + sParamDesc - bestForTerm;
          termScoreSum += bestForTerm + secondary * 0.25;
        }
      }

      const coverage = matchedTerms / termData.length;
      const totalScore = nameBonus + termScoreSum * coverage;

      if (totalScore > 0) {
        matches.push({ id: doc.id, score: totalScore });
      }
    }

    return matches;
  }
}
