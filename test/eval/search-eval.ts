import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  BM25SearchStrategy,
  KeywordSearchStrategy,
  SearchService,
  type SearchStrategy,
  type ToolDocument,
} from "../../src/search/index.js";
import { EVAL_CASES, EVAL_DOCUMENTS, type EvalCase, type EvalCategory } from "./search-fixtures.js";

export type CaseOutcome = {
  id: string;
  category: EvalCategory;
  query: string;
  server?: string;
  expected: string[];
  top5: string[];
  hitAt1: boolean;
  hitAt5: boolean;
  reciprocalRank: number;
  serializedBytes: number;
};

export type StrategyMetrics = {
  strategy: string;
  positiveCases: number;
  noMatchCases: number;
  recallAt1: number;
  recallAt5: number;
  mrr: number;
  noMatchAccuracy: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgSerializedBytes: number;
  outcomes: CaseOutcome[];
};

export function evaluateStrategy(
  strategy: SearchStrategy,
  documents: readonly ToolDocument[],
  cases: readonly EvalCase[],
  latencyIterations = 50,
): StrategyMetrics {
  const service = new SearchService(strategy);
  const outcomes: CaseOutcome[] = [];

  let positiveCases = 0;
  let hitsAt1 = 0;
  let hitsAt5 = 0;
  let rrSum = 0;
  let noMatchCases = 0;
  let noMatchCorrect = 0;
  let totalBytes = 0;

  // Warm up index (if strategy caches it) before timing.
  for (const c of cases) {
    service.search(documents, c.query, { ...(c.server ? { server: c.server } : {}), limit: 5 });
  }

  const latencies: number[] = [];
  for (let iter = 0; iter < latencyIterations; iter++) {
    for (const c of cases) {
      const start = performance.now();
      service.search(documents, c.query, { ...(c.server ? { server: c.server } : {}), limit: 5 });
      latencies.push(performance.now() - start);
    }
  }

  for (const c of cases) {
    const response = service.search(documents, c.query, {
      ...(c.server ? { server: c.server } : {}),
      limit: 5,
    });
    const top5 = response.results.map((r) => r.name);
    const serializedBytes = Buffer.byteLength(JSON.stringify(response), "utf8");
    totalBytes += serializedBytes;

    if (c.expected.length === 0) {
      noMatchCases++;
      const ok = top5.length === 0;
      if (ok) noMatchCorrect++;
      outcomes.push({
        id: c.id,
        category: c.category,
        query: c.query,
        ...(c.server ? { server: c.server } : {}),
        expected: c.expected,
        top5,
        hitAt1: ok,
        hitAt5: ok,
        reciprocalRank: ok ? 1 : 0,
        serializedBytes,
      });
    } else {
      positiveCases++;
      const expectedSet = new Set(c.expected);
      const firstRankIndex = top5.findIndex((name) => expectedSet.has(name));
      const hitAt1 = firstRankIndex === 0;
      const hitAt5 = firstRankIndex !== -1;
      const rr = firstRankIndex === -1 ? 0 : 1 / (firstRankIndex + 1);
      if (hitAt1) hitsAt1++;
      if (hitAt5) hitsAt5++;
      rrSum += rr;

      outcomes.push({
        id: c.id,
        category: c.category,
        query: c.query,
        ...(c.server ? { server: c.server } : {}),
        expected: c.expected,
        top5,
        hitAt1,
        hitAt5,
        reciprocalRank: rr,
        serializedBytes,
      });
    }
  }

  latencies.sort((a, b) => a - b);
  const avgLatencyMs = latencies.reduce((sum, v) => sum + v, 0) / Math.max(1, latencies.length);
  const p95Index = Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95));
  const p95LatencyMs = latencies[p95Index] ?? 0;

  return {
    strategy: strategy.name,
    positiveCases,
    noMatchCases,
    recallAt1: positiveCases > 0 ? hitsAt1 / positiveCases : 0,
    recallAt5: positiveCases > 0 ? hitsAt5 / positiveCases : 0,
    mrr: positiveCases > 0 ? rrSum / positiveCases : 0,
    noMatchAccuracy: noMatchCases > 0 ? noMatchCorrect / noMatchCases : 1,
    avgLatencyMs,
    p95LatencyMs,
    avgSerializedBytes: cases.length > 0 ? totalBytes / cases.length : 0,
    outcomes,
  };
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function formatComparisonReport(results: StrategyMetrics[]): string {
  const lines = [
    "| Strategy | Recall@1 | Recall@5 | MRR | No-Match Acc | Avg Latency (ms) | P95 Latency (ms) | Avg Response (bytes) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of results) {
    lines.push(
      `| ${r.strategy} | ${pct(r.recallAt1)} | ${pct(r.recallAt5)} | ${r.mrr.toFixed(3)} | ${pct(r.noMatchAccuracy)} | ${r.avgLatencyMs.toFixed(3)} | ${r.p95LatencyMs.toFixed(3)} | ${Math.round(r.avgSerializedBytes)} |`,
    );
  }
  return lines.join("\n");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const strategies: SearchStrategy[] = [new KeywordSearchStrategy(), new BM25SearchStrategy()];
  const metrics = strategies.map((s) => evaluateStrategy(s, EVAL_DOCUMENTS, EVAL_CASES));
  process.stdout.write(`${formatComparisonReport(metrics)}\n`);
  for (const m of metrics) {
    const misses = m.outcomes.filter((o) => !o.hitAt1);
    if (misses.length > 0) {
      process.stdout.write(`\n[${m.strategy}] non-top-1 cases (${misses.length}):\n`);
      for (const miss of misses) {
        process.stdout.write(
          `  - ${miss.id} (${miss.category}): query=${JSON.stringify(miss.query)} expected=${JSON.stringify(miss.expected)} got=${JSON.stringify(miss.top5)}\n`,
        );
      }
    }
  }
}
