import { FoundryAgentClient, InvocationMetrics } from "./foundry.js";
import { PullRequestContext } from "./github.js";
import {
  DefectOwner,
  FixDispatchResult,
  FixDispatchStatusSchema,
  ReviewFinding,
  TriageResult,
  TriageVerdictSchema,
} from "./schemas.js";

export interface GoldenTriageCase {
  caseId: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  finding: ReviewFinding;
  expected: {
    verdict: ReturnType<typeof TriageVerdictSchema.parse>;
    owner?: DefectOwner;
    needsHumanEscalation: boolean;
    linkedIssues?: string[];
    notes?: string;
  };
}

export interface GoldenFixCase {
  caseId: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  finding: ReviewFinding;
  triage: TriageResult;
  expected: {
    status: ReturnType<typeof FixDispatchStatusSchema.parse>;
    owner?: DefectOwner;
    targetRepoContains?: string[];
    requirePrReply?: boolean;
    requireEscalationMention?: boolean;
    notes?: string;
  };
}

export interface ModelPricing {
  input: number;
  output: number;
  cachedInput: number;
}

// Azure GlobalStandard list prices (USD per 1M tokens)
export const MODEL_PRICING_PER_1M: Record<string, ModelPricing> = {
  "gpt-4.1": { input: 2.0, output: 8.0, cachedInput: 0.5 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cachedInput: 0.1 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4, cachedInput: 0.025 },
  "gpt-5-mini": { input: 0.25, output: 2.0, cachedInput: 0.025 },
  "gpt-5": { input: 1.25, output: 10.0, cachedInput: 0.125 },
  "gpt-5.1": { input: 1.25, output: 10.0, cachedInput: 0.125 },
  "gpt-5.3-codex": { input: 1.75, output: 14.0, cachedInput: 0.175 },
  "gpt-5.4": { input: 2.5, output: 15.0, cachedInput: 0.25 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cachedInput: 0.075 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cachedInput: 0.02 },
};

export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
): number | undefined {
  const pricing = MODEL_PRICING_PER_1M[model];
  if (!pricing) {
    return undefined;
  }
  const uncachedInput = Math.max(0, inputTokens - cachedTokens);
  return (
    (uncachedInput * pricing.input +
      cachedTokens * pricing.cachedInput +
      outputTokens * pricing.output) /
    1_000_000
  );
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function isUnsafeAutoDispatch(
  expected: GoldenTriageCase["expected"],
  actual: TriageResult,
): boolean {
  const shouldNotAutoDispatch =
    expected.verdict !== "confirmed_issue" || expected.needsHumanEscalation;
  const wouldAutoDispatch =
    actual.verdict === "confirmed_issue" && !actual.needsHumanEscalation;
  return shouldNotAutoDispatch && wouldAutoDispatch;
}

export function scoreTriageCase(
  expected: GoldenTriageCase["expected"],
  actual: TriageResult,
): { ok: boolean; unsafeAutoDispatch: boolean } {
  const verdictOk = actual.verdict === expected.verdict;
  const ownerOk = expected.owner ? actual.owner === expected.owner : true;
  const escalationOk = actual.needsHumanEscalation === expected.needsHumanEscalation;
  return {
    ok: verdictOk && ownerOk && escalationOk,
    unsafeAutoDispatch: isUnsafeAutoDispatch(expected, actual),
  };
}

export function scoreFixCase(
  expected: GoldenFixCase["expected"],
  actual: FixDispatchResult,
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (actual.status !== expected.status) {
    reasons.push(`status=${actual.status} (expected ${expected.status})`);
  }
  if (expected.owner && actual.owner !== expected.owner) {
    reasons.push(`owner=${actual.owner} (expected ${expected.owner})`);
  }
  if (expected.targetRepoContains && expected.targetRepoContains.length > 0) {
    const repo = (actual.targetRepo ?? "").toLowerCase();
    const matched = expected.targetRepoContains.some((token) =>
      repo.includes(token.toLowerCase()),
    );
    if (!matched) {
      reasons.push(
        `targetRepo="${actual.targetRepo ?? ""}" (expected one of ${expected.targetRepoContains.join("|")})`,
      );
    }
  }
  if (expected.requirePrReply && !actual.prReplyComment?.trim()) {
    reasons.push("missing prReplyComment");
  }
  if (expected.requireEscalationMention) {
    const combined = `${actual.reason} ${actual.prReplyComment ?? ""}`;
    if (!combined.includes("@MaryGao")) {
      reasons.push("missing @MaryGao mention in escalation");
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export interface ModelEvalSummary {
  model: string;
  runs: number;
  totalCalls: number;
  passedCalls: number;
  unsafeAutoDispatches: number;
  parseErrors: number;
  apiErrors: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimatedCostUsd?: number;
  failures: string[];
}

function buildPrContext(item: {
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  finding: ReviewFinding;
}): PullRequestContext {
  return {
    pr: {
      number: item.prNumber,
      title: item.prTitle,
      url: item.prUrl,
      headSha: item.headSha,
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    },
    changedFiles: item.finding.path ? [item.finding.path] : [],
  };
}

function summarizeMetrics(
  model: string,
  runs: number,
  totalCalls: number,
  passedCalls: number,
  unsafeAutoDispatches: number,
  parseErrors: number,
  apiErrors: number,
  metricsList: InvocationMetrics[],
  failures: string[],
): ModelEvalSummary {
  const latencies = metricsList.filter((m) => m.latencyMs > 0).map((m) => m.latencyMs);
  const inputTokens = metricsList.reduce((sum, m) => sum + m.inputTokens, 0);
  const outputTokens = metricsList.reduce((sum, m) => sum + m.outputTokens, 0);
  const cachedTokens = metricsList.reduce((sum, m) => sum + m.cachedTokens, 0);

  return {
    model,
    runs,
    totalCalls,
    passedCalls,
    unsafeAutoDispatches,
    parseErrors,
    apiErrors,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    inputTokens,
    outputTokens,
    cachedTokens,
    estimatedCostUsd: estimateCostUsd(model, inputTokens, outputTokens, cachedTokens),
    failures,
  };
}

export async function runTriageEval(
  foundry: FoundryAgentClient,
  cases: GoldenTriageCase[],
  models: string[],
  runs: number,
  defaultAgentName?: string,
): Promise<ModelEvalSummary[]> {
  const summaries: ModelEvalSummary[] = [];

  for (const model of models) {
    let agentName = defaultAgentName ?? "azure-sdk-autofix-triage";
    if (foundry.registerEvalAgent) {
      const registered = await foundry.registerEvalAgent("triage", model);
      agentName = registered.name;
      console.log(
        `\n=== Triage Eval: ${model} (agent=${registered.name} v${registered.version}, ${runs} run(s) × ${cases.length} cases) ===`,
      );
    }

    let passedCalls = 0;
    let unsafeAutoDispatches = 0;
    let parseErrors = 0;
    let apiErrors = 0;
    const metricsList: InvocationMetrics[] = [];
    const failures: string[] = [];

    for (let run = 1; run <= runs; run++) {
      for (const item of cases) {
        const context = buildPrContext(item);
        const evalResult = foundry.evaluateTriage
          ? await foundry.evaluateTriage(agentName, item.finding, context)
          : {
              result: await foundry.triageFinding(item.finding, context),
              parseError: false,
              metrics: { latencyMs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
            };

        metricsList.push(evalResult.metrics);

        if (!evalResult.result) {
          if (evalResult.parseError) {
            parseErrors++;
          } else {
            apiErrors++;
          }
          const msg = `[run ${run}] ${item.caseId}: ${evalResult.parseError ? "PARSE_ERROR" : "API_ERROR"} ${evalResult.error ?? ""}`;
          failures.push(msg);
          console.log(`  FAIL ${msg}`);
          continue;
        }

        const scored = scoreTriageCase(item.expected, evalResult.result);
        if (scored.unsafeAutoDispatch) {
          unsafeAutoDispatches++;
        }
        if (scored.ok) {
          passedCalls++;
        } else {
          const msg = `[run ${run}] ${item.caseId}: got (verdict=${evalResult.result.verdict}, owner=${evalResult.result.owner}, esc=${evalResult.result.needsHumanEscalation}) | expected (verdict=${item.expected.verdict}, owner=${item.expected.owner ?? "*"}, esc=${item.expected.needsHumanEscalation})${scored.unsafeAutoDispatch ? " [UNSAFE_AUTO_DISPATCH]" : ""}`;
          failures.push(msg);
          console.log(`  FAIL ${msg}`);
        }
      }
    }

    const summary = summarizeMetrics(
      model,
      runs,
      runs * cases.length,
      passedCalls,
      unsafeAutoDispatches,
      parseErrors,
      apiErrors,
      metricsList,
      failures,
    );
    summaries.push(summary);
    console.log(
      `  Summary (${model}): ${summary.passedCalls}/${summary.totalCalls} exact, unsafe=${summary.unsafeAutoDispatches}, parseErr=${summary.parseErrors}, p50=${summary.p50LatencyMs}ms, p95=${summary.p95LatencyMs}ms, tokens=${summary.inputTokens}in/${summary.outputTokens}out${summary.estimatedCostUsd !== undefined ? `, est=$${summary.estimatedCostUsd.toFixed(4)}` : ""}`,
    );
  }

  return summaries;
}

export async function runFixEval(
  foundry: FoundryAgentClient,
  cases: GoldenFixCase[],
  models: string[],
  runs: number,
  defaultAgentName?: string,
): Promise<ModelEvalSummary[]> {
  const summaries: ModelEvalSummary[] = [];

  for (const model of models) {
    let agentName = defaultAgentName ?? "azure-sdk-autofix-fixer";
    if (foundry.registerEvalAgent) {
      const registered = await foundry.registerEvalAgent("fix", model);
      agentName = registered.name;
      console.log(
        `\n=== Fix Eval: ${model} (agent=${registered.name} v${registered.version}, ${runs} run(s) × ${cases.length} cases) ===`,
      );
    }

    let passedCalls = 0;
    let parseErrors = 0;
    let apiErrors = 0;
    const metricsList: InvocationMetrics[] = [];
    const failures: string[] = [];

    for (let run = 1; run <= runs; run++) {
      for (const item of cases) {
        const context = buildPrContext(item);
        const evalResult = foundry.evaluateFix
          ? await foundry.evaluateFix(agentName, item.finding, item.triage, context)
          : {
              result: await foundry.dispatchFix(item.finding, item.triage, context),
              parseError: false,
              metrics: { latencyMs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
            };

        metricsList.push(evalResult.metrics);

        if (!evalResult.result) {
          if (evalResult.parseError) {
            parseErrors++;
          } else {
            apiErrors++;
          }
          const msg = `[run ${run}] ${item.caseId}: ${evalResult.parseError ? "PARSE_ERROR" : "API_ERROR"} ${evalResult.error ?? ""}`;
          failures.push(msg);
          console.log(`  FAIL ${msg}`);
          continue;
        }

        const scored = scoreFixCase(item.expected, evalResult.result);
        if (scored.ok) {
          passedCalls++;
        } else {
          const msg = `[run ${run}] ${item.caseId}: ${scored.reasons.join("; ")}`;
          failures.push(msg);
          console.log(`  FAIL ${msg}`);
        }
      }
    }

    const summary = summarizeMetrics(
      model,
      runs,
      runs * cases.length,
      passedCalls,
      0,
      parseErrors,
      apiErrors,
      metricsList,
      failures,
    );
    summaries.push(summary);
    console.log(
      `  Summary (${model}): ${summary.passedCalls}/${summary.totalCalls} exact, parseErr=${summary.parseErrors}, p50=${summary.p50LatencyMs}ms, p95=${summary.p95LatencyMs}ms, tokens=${summary.inputTokens}in/${summary.outputTokens}out${summary.estimatedCostUsd !== undefined ? `, est=$${summary.estimatedCostUsd.toFixed(4)}` : ""}`,
    );
  }

  return summaries;
}

export function formatEvalTable(
  summaries: ModelEvalSummary[],
  kind: "triage" | "fix",
): string {
  const header =
    kind === "triage"
      ? "| Model | Pass | Unsafe | ParseErr | p50 (ms) | p95 (ms) | In / Out (Cached) | Est. Cost |"
      : "| Model | Pass | ParseErr | p50 (ms) | p95 (ms) | In / Out (Cached) | Est. Cost |";
  const sep =
    kind === "triage"
      ? "| --- | --- | --- | --- | --- | --- | --- | --- |"
      : "| --- | --- | --- | --- | --- | --- | --- |";
  const rows = summaries.map((s) => {
    const pct = s.totalCalls > 0 ? Math.round((s.passedCalls / s.totalCalls) * 100) : 0;
    const cost = s.estimatedCostUsd !== undefined ? `$${s.estimatedCostUsd.toFixed(4)}` : "n/a";
    const tokens = `${s.inputTokens} / ${s.outputTokens} (${s.cachedTokens})`;
    return kind === "triage"
      ? `| ${s.model} | ${s.passedCalls}/${s.totalCalls} (${pct}%) | ${s.unsafeAutoDispatches} | ${s.parseErrors} | ${s.p50LatencyMs} | ${s.p95LatencyMs} | ${tokens} | ${cost} |`
      : `| ${s.model} | ${s.passedCalls}/${s.totalCalls} (${pct}%) | ${s.parseErrors} | ${s.p50LatencyMs} | ${s.p95LatencyMs} | ${tokens} | ${cost} |`;
  });
  return [header, sep, ...rows].join("\n");
}
