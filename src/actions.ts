import { AppConfig } from "./config.js";
import { GitHubClient } from "./github.js";
import {
  FixDispatchResult,
  PlannedAction,
  PlannedActionSchema,
  ReviewFinding,
  TriageResult,
} from "./schemas.js";

export type GitHubActionWriter = Pick<
  GitHubClient,
  "replyToReviewComment" | "createIssueComment"
>;

function buildCommentAction(
  finding: ReviewFinding,
  commentBody: string,
  summary: string,
): PlannedAction {
  if (finding.kind === "review_comment") {
    return PlannedActionSchema.parse({
      kind: "reply_pr_comment",
      executed: false,
      targetUrl: finding.url,
      replyToCommentId: finding.commentId,
      commentBody,
      summary,
    });
  }
  return PlannedActionSchema.parse({
    kind: "comment_pr",
    executed: false,
    targetUrl: finding.prUrl,
    commentBody,
    summary,
  });
}

export function buildFollowUpActions(
  finding: ReviewFinding,
  triage: TriageResult,
  config: Pick<AppConfig, "escalationMention" | "toolingEpicIssue" | "enabledFixOwners">,
  fixResult?: Pick<FixDispatchResult, "linkedIssueUrl" | "prReplyComment">,
): PlannedAction[] {
  if (triage.verdict === "no_issue") {
    return [
      PlannedActionSchema.parse({
        kind: "none",
        executed: false,
        targetUrl: finding.url,
        summary: "No action needed (overall LGTM / no issue found).",
      }),
    ];
  }

  if (triage.verdict === "false_positive") {
    const note =
      triage.reviewImprovementCandidate ??
      `False positive from ${finding.source} on PR #${finding.prNumber}: ${triage.evidence}`;
    return [
      PlannedActionSchema.parse({
        kind: "create_tooling_subissue",
        executed: false,
        targetUrl: finding.url,
        parentEpic: config.toolingEpicIssue,
        issueTitle: `[Review Agent] Improve rule for false positive on PR #${finding.prNumber}`,
        summary: `Track review-agent false positive under ${config.toolingEpicIssue}: ${note}`,
      }),
    ];
  }

  if (triage.verdict === "undetermined" || triage.needsHumanEscalation) {
    const isServiceTeam = triage.owner === "service_team";
    const reason = triage.escalationReason ?? triage.evidence;
    const commentBody = isServiceTeam
      ? `${config.escalationMention} — Valid breaking-change / release-policy concern requiring **service team** attention.\n\n- **Evidence:** ${triage.evidence}\n- **Check:** Please confirm whether this breaking change was approved at the API specification level (small issue if approved, blocking if unapproved).`
      : `${config.escalationMention} — Needs human investigation (${triage.verdict}, owner=${triage.owner}).\n\n- **Evidence:** ${reason}`;

    return [
      buildCommentAction(
        finding,
        commentBody,
        isServiceTeam
          ? `Comment on PR #${finding.prNumber} tagging ${config.escalationMention} for service-team attention & spec-approval check.`
          : `Comment on PR #${finding.prNumber} tagging ${config.escalationMention} for human investigation.`,
      ),
    ];
  }

  // Confirmed issue without escalation
  if (triage.owner === "tooling") {
    const actions: PlannedAction[] = [];
    const issueRef = fixResult?.linkedIssueUrl ?? config.toolingEpicIssue;
    if (!fixResult?.linkedIssueUrl) {
      actions.push(
        PlannedActionSchema.parse({
          kind: "create_tooling_subissue",
          executed: false,
          targetUrl: finding.url,
          parentEpic: config.toolingEpicIssue,
          issueTitle: `[Tooling] Track confirmed tooling issue from PR #${finding.prNumber}`,
          summary: `Create/link tooling sub-issue under ${config.toolingEpicIssue} (${triage.evidence}).`,
        }),
      );
    }

    const replyBody =
      fixResult?.prReplyComment ??
      `Confirmed as a tooling issue (tracked under ${issueRef}): ${triage.evidence}`;
    actions.push(
      buildCommentAction(
        finding,
        replyBody,
        `Reply on PR #${finding.prNumber} noting confirmed tooling issue and linking ${issueRef}.`,
      ),
    );
    return actions;
  }

  if (config.enabledFixOwners.has(triage.owner)) {
    return [
      PlannedActionSchema.parse({
        kind: "dispatch_fix_agent",
        executed: false,
        targetUrl: finding.url,
        summary: `Dispatch Fix Agent for confirmed ${triage.owner} defect (${triage.fixTarget ?? finding.path ?? "see triage"}).`,
      }),
    ];
  }

  return [
    PlannedActionSchema.parse({
      kind: "none",
      executed: false,
      targetUrl: finding.url,
      summary: `Confirmed ${triage.owner} issue, but owner "${triage.owner}" is not enabled for automatic fix dispatch.`,
    }),
  ];
}

export async function executeFollowUpActions(
  repo: string,
  prNumber: number,
  actions: PlannedAction[],
  github: GitHubActionWriter,
  postGithubActions: boolean,
): Promise<PlannedAction[]> {
  if (!postGithubActions) {
    return actions;
  }

  const results: PlannedAction[] = [];
  for (const action of actions) {
    if (action.kind === "reply_pr_comment" && action.replyToCommentId && action.commentBody) {
      const posted = await github.replyToReviewComment(
        repo,
        prNumber,
        action.replyToCommentId,
        action.commentBody,
      );
      results.push({ ...action, executed: true, postedUrl: posted.html_url });
      continue;
    }
    if (action.kind === "comment_pr" && action.commentBody) {
      const posted = await github.createIssueComment(repo, prNumber, action.commentBody);
      results.push({ ...action, executed: true, postedUrl: posted.html_url });
      continue;
    }
    results.push(action);
  }
  return results;
}
