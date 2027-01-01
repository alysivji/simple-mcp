import { describe, expect, it } from "vitest";
import { BM25SearchStrategy, KeywordSearchStrategy } from "../src/search/index.js";
import { evaluateStrategy, formatComparisonReport } from "./eval/search-eval.js";
import { EVAL_CASES, EVAL_DOCUMENTS } from "./eval/search-fixtures.js";

describe("search evaluation suite", () => {
  it("evaluates KeywordSearchStrategy and BM25SearchStrategy deterministically on the same dataset", () => {
    const keyword = evaluateStrategy(new KeywordSearchStrategy(), EVAL_DOCUMENTS, EVAL_CASES, 25);
    const bm25 = evaluateStrategy(new BM25SearchStrategy(), EVAL_DOCUMENTS, EVAL_CASES, 25);

    const report = formatComparisonReport([keyword, bm25]);
    console.log(`\n${report}\n`);

    for (const m of [keyword, bm25]) {
      const misses = m.outcomes.filter((o) => !o.hitAt1);
      if (misses.length > 0) {
        console.log(`[${m.strategy}] non-top-1 cases (${misses.length}):`);
        for (const miss of misses) {
          console.log(
            `  - ${miss.id} (${miss.category}): query=${JSON.stringify(miss.query)} expected=${JSON.stringify(miss.expected)} got=${JSON.stringify(miss.top5)}`,
          );
        }
      }
    }

    // Both strategies should achieve strong recall on the fixture dataset.
    expect(keyword.recallAt5).toBeGreaterThanOrEqual(0.9);
    expect(bm25.recallAt5).toBeGreaterThanOrEqual(0.95);
    expect(bm25.recallAt1).toBeGreaterThanOrEqual(0.9);
    expect(bm25.mrr).toBeGreaterThanOrEqual(0.9);
    expect(keyword.noMatchAccuracy).toBe(1);
    expect(bm25.noMatchAccuracy).toBe(1);
  });
});
