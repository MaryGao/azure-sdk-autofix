import { getLanguageProfile } from "../languages.js";
import { GitHubClient, GitHubIssueSummary, parseIssueRef } from "../github.js";
import { FixDispatchResult, ReviewFinding, TriageResult } from "../schemas.js";

export type ToolingSubIssueReader = Pick<GitHubClient, "listSubIssues">;

export interface ToolingIssueResolution {
  parentEpic: string;
  parentRepo: string;
  parentIssueNumber: number;
  matchedIssue?: GitHubIssueSummary;
  matchScore: number;
  proposedTitle: string;
  proposedBody: string;
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "only",
  "also",
  "does",
  "not",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "should",
  "must",
  "tool",
  "issue",
  "review",
  "agent",
  "track",
  "confirmed",
  "tooling",
  "improve",
  "rule",
  "false",
  "positive",
  "change",
  "changes",
  "azure",
  "sdk",
  "autopr",
  "pull",
  "request",
]);

export function tokenizeForDedup(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/[`'"()[\]{}:;,!?]/g, " ")
    .replace(/\s+/g, " ");
  const tokens = new Set<string>();
  for (const raw of normalized.split(" ")) {
    const token = raw.trim();
    if (token.length < 3) {
      continue;
    }
    if (/^\d+$/.test(token)) {
      continue;
    }
    if (STOPWORDS.has(token)) {
      continue;
    }
    tokens.add(token);
  }
  return tokens;
}

function formatReviewSystem(source: ReviewFinding["source"]): {
  prefix: string;
  label: string;
} {
  if (source === "copilot-code-review") {
    return { prefix: "[Review Agent - CCR]", label: "Copilot Code Review (CCR)" };
  }
  if (source === "agentic-workflow") {
    return { prefix: "[Review Agent - Agentic Workflow]", label: "Agentic Workflow" };
  }
  return { prefix: "[Review Agent]", label: source };
}

export function buildProposedToolingIssue(
  finding: ReviewFinding,
  triage: TriageResult,
  parentEpic: string,
): { title: string; body: string } {
  const isFalsePositive = triage.verdict === "false_positive";
  const reviewSystem = formatReviewSystem(finding.source);
  const languageProfile = getLanguageProfile(finding.repo);
  const prefix = isFalsePositive
    ? reviewSystem.prefix
    : triage.owner === "codegen"
      ? languageProfile.codegenIssuePrefix
      : "[Tooling]";
  const summarySource = (
    triage.reviewImprovementCandidate?.trim() ||
    triage.evidence?.trim() ||
    finding.body.trim()
  )
    .replace(/\r?\n+/g, " ")
    .trim();
  const compactSummary =
    summarySource.length > 90 ? `${summarySource.slice(0, 87).trimEnd()}...` : summarySource;

  const title = `${prefix} ${compactSummary}`;
  const lines = [
    `Tracked as a sub-issue of ${parentEpic}.`,
    "",
    "## Source Finding",
    "- **Scope:** Mgmt (JS Management-Plane AutoPR)",
    `- **Review Comment:** ${finding.url} (\`${finding.findingId}\`, source=\`${finding.source}\`)`,
    ...(isFalsePositive
      ? [`- **Review System:** ${reviewSystem.label} (\`${finding.source}\`)`]
      : []),
    ...(finding.path ? [`- **Path:** \`${finding.path}${finding.line ? `:${finding.line}` : ""}\``] : []),
    `- **Triage verdict:** \`${triage.verdict}\` (owner=\`${triage.owner}\`, confidence=\`${triage.confidence}\`)`,
    "",
    "## Evidence",
    triage.evidence,
  ];

  if (triage.reviewImprovementCandidate?.trim()) {
    lines.push("", "## Review Improvement Candidate", triage.reviewImprovementCandidate.trim());
  }

  lines.push("", "## Original Review Comment", `> ${finding.body.replace(/\r?\n/g, "\n> ")}`);

  return { title, body: lines.join("\n") };
}

export interface RankedSubIssueCandidate {
  issue: GitHubIssueSummary;
  score: number;
  titleHits: number;
}

export type SubIssueDedupJudge = (
  candidate: GitHubIssueSummary,
  finding: ReviewFinding,
  triage: TriageResult,
) => Promise<{ isDuplicate: boolean; reason: string }>;

export function rankCandidateSubIssues(
  subIssues: GitHubIssueSummary[],
  finding: ReviewFinding,
  triage: TriageResult,
  limit = 5,
): RankedSubIssueCandidate[] {
  if (subIssues.length === 0) {
    return [];
  }

  const queryText = [
    triage.evidence,
    triage.reviewImprovementCandidate ?? "",
    triage.fixTarget ?? "",
    finding.path ?? "",
    finding.body,
  ].join(" ");
  const queryTokens = tokenizeForDedup(queryText);
  if (queryTokens.size === 0) {
    return [];
  }

  const scored: RankedSubIssueCandidate[] = [];

  for (const issue of subIssues) {
    const titleTokens = tokenizeForDedup(issue.title);
    if (titleTokens.size === 0) {
      continue;
    }

    let titleHits = 0;
    for (const token of titleTokens) {
      if (queryTokens.has(token)) {
        titleHits++;
      }
    }

    const titleRecall = titleHits / titleTokens.size;
    const bodyTokens = tokenizeForDedup(issue.body);
    let bodyHits = 0;
    for (const token of bodyTokens) {
      if (queryTokens.has(token)) {
        bodyHits++;
      }
    }
    const bodyBonus = bodyTokens.size > 0 ? Math.min(0.15, (bodyHits / bodyTokens.size) * 0.15) : 0;
    const openBonus = issue.state === "open" ? 0.05 : 0;
    const rawScore = titleHits >= 1 ? titleRecall + bodyBonus + openBonus : 0;
    const score = Math.min(1, Number(rawScore.toFixed(3)));

    if (score > 0) {
      scored.push({ issue, score, titleHits });
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

export function findMatchingSubIssue(
  subIssues: GitHubIssueSummary[],
  finding: ReviewFinding,
  triage: TriageResult,
  fixResult?: Pick<FixDispatchResult, "linkedIssueUrl">,
): { matchedIssue?: GitHubIssueSummary; score: number } {
  if (subIssues.length === 0) {
    return { matchedIssue: undefined, score: 0 };
  }

  // 1. Direct URL or issue-number match if Fix Agent already suggested a linkedIssueUrl.
  if (fixResult?.linkedIssueUrl) {
    const normalizedLinked = fixResult.linkedIssueUrl.trim().toLowerCase();
    const direct = subIssues.find(
      (issue) => issue.html_url.toLowerCase() === normalizedLinked,
    );
    if (direct) {
      return { matchedIssue: direct, score: 1 };
    }
  }

  // 2. Match known recurring generated-code false positives (e.g. *Context.ts credentials.scopes)
  // against existing generated-code suppression sub-issues (such as #41197) so we never open duplicates.
  if (triage.verdict === "false_positive" && triage.owner === "tooling") {
    const combinedLower = [
      triage.evidence,
      triage.reviewImprovementCandidate ?? "",
      finding.path ?? "",
      finding.body,
    ]
      .join(" ")
      .toLowerCase();
    const isGeneratedCodeFp =
      /generated\s+(?:arm\s+)?(?:sdk\s+)?(?:source\s+)?(?:code|files?)/.test(combinedLower) ||
      /context\.ts/.test(combinedLower) ||
      /credentials\.scopes|sovereign|cloudsetting|token\s+(?:scope|audience)/.test(combinedLower);
    if (isGeneratedCodeFp) {
      const existingGeneratedCodeIssue = subIssues.find((issue) => {
        const titleLower = issue.title.toLowerCase();
        return (
          titleLower.includes("generated") &&
          (titleLower.includes("code") || titleLower.includes("credentials.scopes"))
        );
      });
      if (existingGeneratedCodeIssue) {
        return { matchedIssue: existingGeneratedCodeIssue, score: 0.95 };
      }
    }
  }

  // 3. Token overlap between the finding/triage text and each sub-issue title + body.
  const ranked = rankCandidateSubIssues(subIssues, finding, triage, 5);
  const best = ranked.find((candidate) => candidate.titleHits >= 2);
  if (best && best.score >= 0.35) {
    return { matchedIssue: best.issue, score: best.score };
  }
  return { matchedIssue: undefined, score: best?.score ?? 0 };
}

export async function resolveToolingSubIssue(
  finding: ReviewFinding,
  triage: TriageResult,
  parentEpic: string,
  github: ToolingSubIssueReader,
  fixResult?: Pick<FixDispatchResult, "linkedIssueUrl">,
  dedupJudge?: SubIssueDedupJudge,
): Promise<ToolingIssueResolution> {
  const { repo: parentRepo, issueNumber: parentIssueNumber } = parseIssueRef(parentEpic);
  const { title: proposedTitle, body: proposedBody } = buildProposedToolingIssue(
    finding,
    triage,
    parentEpic,
  );

  let subIssues: GitHubIssueSummary[] = [];
  try {
    subIssues = await github.listSubIssues(parentRepo, parentIssueNumber);
  } catch {
    // Graceful fallback: if listing sub-issues fails, proceed with proposed new sub-issue.
    return {
      parentEpic,
      parentRepo,
      parentIssueNumber,
      matchedIssue: undefined,
      matchScore: 0,
      proposedTitle,
      proposedBody,
    };
  }

  const { matchedIssue, score } = findMatchingSubIssue(subIssues, finding, triage, fixResult);
  if (matchedIssue) {
    // If an LLM dedup judge is provided and the deterministic score is borderline (< 0.65),
    // verify the match to prevent false merges.
    if (dedupJudge && score < 0.65) {
      try {
        const verdict = await dedupJudge(matchedIssue, finding, triage);
        if (!verdict.isDuplicate) {
          return {
            parentEpic,
            parentRepo,
            parentIssueNumber,
            matchedIssue: undefined,
            matchScore: score,
            proposedTitle,
            proposedBody,
          };
        }
      } catch {
        // Keep deterministic match on judge error.
      }
    }
    return {
      parentEpic,
      parentRepo,
      parentIssueNumber,
      matchedIssue,
      matchScore: score,
      proposedTitle,
      proposedBody,
    };
  }

  // Hybrid retrieval: if deterministic match missed a paraphrase, ask the judge on top candidates (>= 0.18).
  if (dedupJudge) {
    const candidates = rankCandidateSubIssues(subIssues, finding, triage, 5).filter(
      (c) => c.score >= 0.18,
    );
    for (const candidate of candidates) {
      try {
        const verdict = await dedupJudge(candidate.issue, finding, triage);
        if (verdict.isDuplicate) {
          return {
            parentEpic,
            parentRepo,
            parentIssueNumber,
            matchedIssue: candidate.issue,
            matchScore: candidate.score,
            proposedTitle,
            proposedBody,
          };
        }
      } catch {
        // Continue checking remaining candidates.
      }
    }
  }

  return {
    parentEpic,
    parentRepo,
    parentIssueNumber,
    matchedIssue: undefined,
    matchScore: score,
    proposedTitle,
    proposedBody,
  };
}
