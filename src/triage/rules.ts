import { PullRequestContext } from "../github.js";
import { ReviewFinding, TriageResult, TriageResultSchema } from "../schemas.js";

export interface DeterministicTriageMatch {
  ruleId: string;
  result: TriageResult;
}

const CRITICAL_DEFECT_GUARD =
  /\b(security|vulnerability|data\s+corruption|access\.internal|@access\s*\(\s*access\.internal|compile\s+error|syntax\s+error|broken\s+import|duplicate\s+import|null\s+dereference|breaking\s+change)\b/i;

const CLEAN_LGTM_PATTERNS = [
  /approval\s+recommended/i,
  /no\s+actionable\s+issues\s+(?:were\s+)?found/i,
  /no\s+open\s+issues/i,
  /found\s+no\s+(?:tooling\s+or\s+api\s+design\s+|api\s+design\s+|blocking\s+)?issues/i,
  /no\s+(?:api\s+design|tooling|blocking|concrete)\s+issues?\s+(?:were\s+)?found/i,
  /with\s+no\s+concrete\s+defect\s+reported/i,
  /^\s*lgtm[\s!.]*$/i,
];

const CONCRETE_DEFECT_MARKERS = [
  /🔴/,
  /\btool\s+issue\b/i,
  /\bbreaking\s+change\b/i,
  /\bshould\s+(?:be|not)\b/i,
  /\bmust\s+(?:be|not)\b/i,
  /\bfails?\s+to\s+compile\b/i,
  /\bmissing\s+(?:from|in)\b/i,
];

function isCleanReviewOverview(finding: ReviewFinding): boolean {
  // Only auto-classify top-level review summaries (never inline line comments or human discussions).
  if (finding.kind !== "review" || finding.source === "human") {
    return false;
  }
  const body = finding.body.trim();
  const hasCleanSignal = CLEAN_LGTM_PATTERNS.some((pattern) => pattern.test(body));
  if (!hasCleanSignal) {
    return false;
  }
  // Guard: if the summary also mentions concrete defect markers, defer to Foundry Triage.
  if (CONCRETE_DEFECT_MARKERS.some((pattern) => pattern.test(body))) {
    return false;
  }
  return true;
}

function isBetaSamePreviewApiVersionFp(finding: ReviewFinding): boolean {
  const body = finding.body;
  const mentionsBetaToBeta =
    /\d+\.\d+\.\d+-beta\.\d+[\s\S]{0,80}\d+\.\d+\.\d+-beta\.\d+/i.test(body) ||
    /beta-to-beta/i.test(body);
  const mentionsPreviewApiVersion =
    /preview/i.test(body) &&
    /(?:api[- ]?version|strictly\s+newer|same\s+(?:preview\s+)?api[- ]?version|api-version-not-newer)/i.test(
      body,
    );
  return mentionsBetaToBeta && mentionsPreviewApiVersion;
}

function isGeneratedContextScopesFp(finding: ReviewFinding): boolean {
  if (finding.source === "human") {
    return false;
  }
  const combined = `${finding.path ?? ""}\n${finding.body}`;
  if (CRITICAL_DEFECT_GUARD.test(finding.body)) {
    return false;
  }
  const isContextFile = /context\.ts$/i.test(finding.path ?? "") || /\*Context\.ts/i.test(finding.body);
  const isScopeOrCloudComment =
    /credentials\.scopes|cloudsetting|sovereign|public[- ]azure\s+arm\s+token|token\s+(?:scope|audience)/i.test(
      combined,
    );
  return isContextFile && isScopeOrCloudComment;
}

/**
 * Evaluates 100% deterministic, policy-locked triage rules before invoking Foundry.
 * Returns undefined for any finding that requires LLM judgment.
 */
export function evaluateDeterministicTriageRule(
  finding: ReviewFinding,
  _context?: PullRequestContext,
): DeterministicTriageMatch | undefined {
  if (isCleanReviewOverview(finding)) {
    return {
      ruleId: "deterministic:clean-review-overview",
      result: TriageResultSchema.parse({
        findingId: finding.findingId,
        verdict: "no_issue",
        confidence: "high",
        owner: "none",
        evidence:
          "[Rule deterministic:clean-review-overview] Automated top-level review summary reports no concrete defect.",
        needsHumanEscalation: false,
      }),
    };
  }

  if (isBetaSamePreviewApiVersionFp(finding)) {
    return {
      ruleId: "deterministic:beta-same-preview-api-version",
      result: TriageResultSchema.parse({
        findingId: finding.findingId,
        verdict: "false_positive",
        confidence: "high",
        owner: "tooling",
        targetRepo: "Azure/azure-sdk-for-js",
        evidence:
          "[Rule deterministic:beta-same-preview-api-version] Beta-to-beta releases targeting the same preview api-version are valid for JS management-plane SDKs.",
        needsHumanEscalation: false,
        reviewImprovementCandidate:
          "Allow beta-to-beta version bumps targeting the same preview api-version in api-version-not-newer checks.",
      }),
    };
  }

  if (isGeneratedContextScopesFp(finding)) {
    return {
      ruleId: "deterministic:generated-context-scopes-fp",
      result: TriageResultSchema.parse({
        findingId: finding.findingId,
        verdict: "false_positive",
        confidence: "high",
        owner: "tooling",
        targetRepo: "Azure/azure-sdk-for-js",
        evidence:
          "[Rule deterministic:generated-context-scopes-fp] Non-critical generated *Context.ts credentials.scopes / sovereign-cloud token scope comments are suppressed (tracked in Azure/azure-sdk-for-js#41197).",
        needsHumanEscalation: false,
        reviewImprovementCandidate:
          "Skip routine generated *Context.ts credentials.scopes / sovereign-cloud comments in review guidance (Azure/azure-sdk-for-js#41197).",
      }),
    };
  }

  return undefined;
}
