import { GitHubClient, PullRequestSummary } from "../github.js";
import { getLanguageProfile, SdkLanguage } from "../languages.js";
import { SpecBreakingChangeCheck, SpecBreakingChangeCheckSchema } from "../schemas.js";

export type SpecPrReader = Pick<GitHubClient, "getPullRequest" | "listCommitPullRequests">;

export interface SpecReference {
  repo: string;
  prNumber?: number;
  commitSha?: string;
}

const GENERAL_BREAKING_REQUIRED_LABELS = new Set([
  "breakingchangereviewrequired",
  "breakingchange-review-required",
]);

function isGeneralBreakingApprovalLabel(label: string, langApprovalLabels: Set<string>): boolean {
  const lower = label.toLowerCase();
  if (langApprovalLabels.has(lower)) {
    return true;
  }
  return (
    lower === "breakingchange-approved" ||
    lower === "breakingchange-approved-userimpact" ||
    lower.startsWith("approved-breakingchange") ||
    lower.startsWith("versioning-approved") ||
    lower === "typespec-suppressions-approved"
  );
}

export function extractSpecReference(prBody: string): SpecReference | undefined {
  if (!prBody) {
    return undefined;
  }

  const prMatch = prBody.match(
    /https?:\/\/github\.com\/(Azure\/azure-rest-api-specs(?:-pr)?)\/pull\/(\d+)/i,
  );
  if (prMatch) {
    return {
      repo: prMatch[1],
      prNumber: Number(prMatch[2]),
    };
  }

  const commitMatch = prBody.match(
    /https?:\/\/github\.com\/(Azure\/azure-rest-api-specs(?:-pr)?)\/(?:commit|blob)\/([0-9a-f]{7,40})/i,
  );
  if (commitMatch) {
    return {
      repo: commitMatch[1],
      commitSha: commitMatch[2],
    };
  }

  return undefined;
}

export function evaluateSpecBreakingChangeApproval(
  specPr: Pick<PullRequestSummary, "number" | "url" | "labels">,
  specRepo: string,
  specCommitSha?: string,
  language: SdkLanguage = "js",
): SpecBreakingChangeCheck {
  const profile = getLanguageProfile(language);
  const langApprovalSet = new Set(profile.specBreakingApprovalLabels.map((l) => l.toLowerCase()));
  const langRequiredSet = new Set(profile.specBreakingRequiredLabels.map((l) => l.toLowerCase()));
  const langLabel = language.toUpperCase();

  const labels = specPr.labels;
  const lowerLabels = labels.map((label) => label.toLowerCase());

  const langApproved = labels.filter((label) => langApprovalSet.has(label.toLowerCase()));
  const generalApproved = labels.filter((label) =>
    isGeneralBreakingApprovalLabel(label, langApprovalSet),
  );
  const langRequired = labels.filter((label) => langRequiredSet.has(label.toLowerCase()));
  const generalRequired = labels.filter((label) =>
    GENERAL_BREAKING_REQUIRED_LABELS.has(label.toLowerCase()),
  );

  // Language-specific breaking-change approval label is authoritative even when
  // BreakingChangeReviewRequired / BreakingChange-<Lang>-Sdk remain on the PR.
  if (langApproved.length > 0) {
    const matchedLabels = Array.from(new Set([...langApproved, ...generalApproved]));
    return SpecBreakingChangeCheckSchema.parse({
      status: "approved",
      severity: "small_issue",
      specRepo,
      specPrNumber: specPr.number,
      specPrUrl: specPr.url,
      specCommitSha,
      matchedLabels,
      summary: `Spec PR ${specRepo}#${specPr.number} has ${langLabel} breaking-change approval (${matchedLabels.join(", ")}) -> small issue.`,
    });
  }

  // General breaking-change approval without an unapproved language-specific breaking-change flag.
  if (generalApproved.length > 0 && langRequired.length === 0) {
    return SpecBreakingChangeCheckSchema.parse({
      status: "approved",
      severity: "small_issue",
      specRepo,
      specPrNumber: specPr.number,
      specPrUrl: specPr.url,
      specCommitSha,
      matchedLabels: generalApproved,
      summary: `Spec PR ${specRepo}#${specPr.number} has spec-level breaking-change approval (${generalApproved.join(", ")}) -> small issue.`,
    });
  }

  // Pending language or general breaking-change review labels, or no approval labels at all.
  const unmatchedReviewLabels = Array.from(new Set([...langRequired, ...generalRequired]));
  const detail =
    unmatchedReviewLabels.length > 0
      ? `pending review labels without ${langLabel} approval (${unmatchedReviewLabels.join(", ")})`
      : `no breaking-change approval labels found (labels: ${lowerLabels.length > 0 ? labels.join(", ") : "none"})`;

  return SpecBreakingChangeCheckSchema.parse({
    status: "unapproved",
    severity: "major_blocker",
    specRepo,
    specPrNumber: specPr.number,
    specPrUrl: specPr.url,
    specCommitSha,
    matchedLabels: unmatchedReviewLabels,
    summary: `Spec PR ${specRepo}#${specPr.number} has unapproved breaking changes (${detail}) -> major blocker.`,
  });
}

export async function checkSpecBreakingChangeApproval(
  prBody: string,
  github: SpecPrReader,
  language: SdkLanguage = "js",
): Promise<SpecBreakingChangeCheck> {
  const ref = extractSpecReference(prBody);
  if (!ref) {
    return SpecBreakingChangeCheckSchema.parse({
      status: "unknown",
      severity: "unknown",
      matchedLabels: [],
      summary: "Could not locate an azure-rest-api-specs PR or commit URL in the AutoPR description.",
    });
  }

  try {
    let specPr: PullRequestSummary | undefined;
    if (ref.prNumber) {
      specPr = await github.getPullRequest(ref.repo, ref.prNumber);
    } else if (ref.commitSha) {
      const prs = await github.listCommitPullRequests(ref.repo, ref.commitSha);
      specPr = prs[0];
    }

    if (!specPr) {
      return SpecBreakingChangeCheckSchema.parse({
        status: "unknown",
        severity: "unknown",
        specRepo: ref.repo,
        specCommitSha: ref.commitSha,
        matchedLabels: [],
        summary: `No originating PR found in ${ref.repo} for commit ${ref.commitSha ?? "unknown"}.`,
      });
    }

    return evaluateSpecBreakingChangeApproval(specPr, ref.repo, ref.commitSha, language);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return SpecBreakingChangeCheckSchema.parse({
      status: "unknown",
      severity: "unknown",
      specRepo: ref.repo,
      specPrNumber: ref.prNumber,
      specCommitSha: ref.commitSha,
      matchedLabels: [],
      summary: `Failed to inspect spec PR in ${ref.repo}: ${message}`,
    });
  }
}
