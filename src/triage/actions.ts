import { AppConfig } from "../config.js";
import { buildOwnerFixWorkflowAction } from "../fix/runner.js";
import { AUTOFIX_COMMENT_MARKER, GitHubClient, parseIssueRef } from "../github.js";
import {
  FixDispatchResult,
  PlannedAction,
  PlannedActionSchema,
  ReviewFinding,
  SpecBreakingChangeCheck,
  TriageResult,
} from "../schemas.js";
import { buildProposedToolingIssue, ToolingIssueResolution } from "./tooling.js";

export type GitHubActionWriter = Pick<
  GitHubClient,
  "replyToReviewComment" | "createIssueComment"
> &
  Partial<Pick<GitHubClient, "createIssue" | "addSubIssue" | "dispatchWorkflow">>;

export interface FollowUpContext {
  toolingResolution?: ToolingIssueResolution;
  codegenResolution?: ToolingIssueResolution;
  specApproval?: SpecBreakingChangeCheck;
}

export type FollowUpConfig = Pick<
  AppConfig,
  "escalationMention" | "toolingEpicIssue" | "enabledFixOwners"
> &
  Partial<
    Pick<
      AppConfig,
      | "sdkLanguage"
      | "fixMode"
      | "toolingIssueLabels"
      | "codegenEpicIssue"
      | "codegenIssueLabels"
      | "monitorRepo"
      | "sdkFixWorkflowRepo"
      | "sdkFixWorkflowFile"
      | "sdkFixWorkflowRef"
      | "toolingFixWorkflowRepo"
      | "codegenFixWorkflowRepo"
      | "specFixWorkflowRepo"
    >
  >;

function buildNewSubIssuePlaceholder(parentEpic: string): string {
  return `<new sub-issue under ${parentEpic}>`;
}

function buildCommentAction(
  finding: ReviewFinding,
  commentBody: string,
  summary: string,
  extra?: Partial<Pick<PlannedAction, "matchedIssueUrl" | "issueTitle" | "parentEpic">>,
): PlannedAction {
  if (finding.kind === "review_comment") {
    return PlannedActionSchema.parse({
      kind: "reply_pr_comment",
      executed: false,
      targetUrl: finding.url,
      replyToCommentId: finding.commentId,
      commentBody,
      summary,
      ...extra,
    });
  }
  return PlannedActionSchema.parse({
    kind: "comment_pr",
    executed: false,
    targetUrl: finding.prUrl,
    commentBody,
    summary,
    ...extra,
  });
}

function formatServiceTeamEscalationComment(
  escalationMention: string,
  triage: TriageResult,
  specApproval?: SpecBreakingChangeCheck,
): { commentBody: string; summarySuffix: string } {
  if (specApproval?.status === "approved") {
    const labelsText =
      specApproval.matchedLabels.length > 0
        ? specApproval.matchedLabels.map((label) => `\`${label}\``).join(", ")
        : "spec-level approval";
    const specLink = specApproval.specPrUrl ?? specApproval.specRepo ?? "originating spec PR";
    return {
      commentBody:
        `${escalationMention} — **Small Issue (Spec-Approved Breaking Change)** requiring **service team** awareness.\n\n` +
        `- **Severity:** Small issue (non-blocking — breaking change was approved at the API specification level)\n` +
        `- **Spec PR:** ${specLink} (approval labels: ${labelsText})\n` +
        `- **Evidence:** ${triage.evidence}`,
      summarySuffix: `small issue (spec-approved on ${specApproval.specRepo ?? "specs"}#${specApproval.specPrNumber ?? "?"})`,
    };
  }

  if (specApproval?.status === "unapproved") {
    const specLink = specApproval.specPrUrl ?? specApproval.specRepo ?? "originating spec PR";
    return {
      commentBody:
        `${escalationMention} — **Major Blocker (Unapproved Breaking Change)** requiring **service team** approval.\n\n` +
        `- **Severity:** Major blocker (no JS/spec-level breaking-change approval found)\n` +
        `- **Spec PR:** ${specLink}\n` +
        `- **Spec Check:** ${specApproval.summary}\n` +
        `- **Evidence:** ${triage.evidence}\n` +
        `- **Action Required:** Please provide service-team justification and obtain breaking-change approval before release.`,
      summarySuffix: `major blocker (unapproved on ${specApproval.specRepo ?? "specs"}#${specApproval.specPrNumber ?? "?"})`,
    };
  }

  const checkNote = specApproval
    ? `\n- **Spec Check:** ${specApproval.summary}`
    : "";
  return {
    commentBody:
      `${escalationMention} — Valid breaking-change / release-policy concern requiring **service team** attention.\n\n` +
      `- **Evidence:** ${triage.evidence}${checkNote}\n` +
      `- **Check:** Please confirm whether this breaking change was approved at the API specification level (small issue if approved, major blocker if unapproved).`,
    summarySuffix: "spec-approval status unknown (manual check needed)",
  };
}

export function buildFollowUpActions(
  finding: ReviewFinding,
  triage: TriageResult,
  config: FollowUpConfig,
  fixResult?: Pick<
    FixDispatchResult,
    | "status"
    | "canFixDirectly"
    | "linkedIssueUrl"
    | "prReplyComment"
    | "targetRepo"
    | "rootCauseAnalysis"
    | "edits"
    | "prTitle"
    | "validationCommand"
    | "reason"
  >,
  context?: FollowUpContext,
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
    const matched = context?.toolingResolution?.matchedIssue;
    if (matched) {
      return [
        PlannedActionSchema.parse({
          kind: "create_tooling_subissue",
          executed: false,
          targetUrl: finding.url,
          parentEpic: config.toolingEpicIssue,
          matchedIssueUrl: matched.html_url,
          issueTitle: matched.title,
          summary: `Matched existing sub-issue #${matched.number} under ${config.toolingEpicIssue} (${matched.html_url}); no duplicate issue needed.`,
        }),
      ];
    }

    const proposed = context?.toolingResolution
      ? {
          title: context.toolingResolution.proposedTitle,
          body: context.toolingResolution.proposedBody,
        }
      : buildProposedToolingIssue(finding, triage, config.toolingEpicIssue);
    const note =
      triage.reviewImprovementCandidate ??
      `False positive from ${finding.source} on PR #${finding.prNumber}: ${triage.evidence}`;
    return [
      PlannedActionSchema.parse({
        kind: "create_tooling_subissue",
        executed: false,
        targetUrl: finding.url,
        parentEpic: config.toolingEpicIssue,
        issueTitle: proposed.title,
        issueBody: proposed.body,
        issueLabels: config.toolingIssueLabels ?? ["Mgmt"],
        summary: `Track review-agent false positive under ${config.toolingEpicIssue}: ${note}`,
      }),
    ];
  }

  if (triage.verdict === "undetermined" || triage.needsHumanEscalation) {
    const isServiceTeam = triage.owner === "service_team";
    const reason = triage.escalationReason ?? triage.evidence;
    if (isServiceTeam) {
      const { commentBody, summarySuffix } = formatServiceTeamEscalationComment(
        config.escalationMention,
        triage,
        context?.specApproval,
      );
      return [
        buildCommentAction(
          finding,
          commentBody,
          `Comment on PR #${finding.prNumber} tagging ${config.escalationMention} for service-team attention (${summarySuffix}).`,
        ),
      ];
    }

    const commentBody = `${config.escalationMention} — Needs human investigation (${triage.verdict}, owner=${triage.owner}).\n\n- **Evidence:** ${reason}`;
    return [
      buildCommentAction(
        finding,
        commentBody,
        `Comment on PR #${finding.prNumber} tagging ${config.escalationMention} for human investigation.`,
      ),
    ];
  }

  // Confirmed issue without escalation
  if (triage.owner === "tooling") {
    const actions: PlannedAction[] = [];
    const matched = context?.toolingResolution?.matchedIssue;
    const existingIssueUrl = matched?.html_url ?? fixResult?.linkedIssueUrl;

    if (existingIssueUrl) {
      const replyBody =
        fixResult?.prReplyComment && fixResult.prReplyComment.includes(existingIssueUrl)
          ? fixResult.prReplyComment
          : `Confirmed as a tooling issue, tracked in ${existingIssueUrl}${matched ? ` (${matched.title})` : ""}: ${triage.evidence}`;
      actions.push(
        buildCommentAction(
          finding,
          replyBody,
          matched
            ? `Matched existing known sub-issue #${matched.number} under ${config.toolingEpicIssue}; reply on PR #${finding.prNumber} linking ${existingIssueUrl} (skipping direct fix for now).`
            : `Reply on PR #${finding.prNumber} noting confirmed tooling issue and linking ${existingIssueUrl} (skipping direct fix for now).`,
          {
            matchedIssueUrl: existingIssueUrl,
            issueTitle: matched?.title,
            parentEpic: config.toolingEpicIssue,
          },
        ),
      );
      return actions;
    }

    const proposed = context?.toolingResolution
      ? {
          title: context.toolingResolution.proposedTitle,
          body: context.toolingResolution.proposedBody,
        }
      : buildProposedToolingIssue(finding, triage, config.toolingEpicIssue);
    const placeholder = buildNewSubIssuePlaceholder(config.toolingEpicIssue);

    actions.push(
      PlannedActionSchema.parse({
        kind: "create_tooling_subissue",
        executed: false,
        targetUrl: finding.url,
        parentEpic: config.toolingEpicIssue,
        issueTitle: proposed.title,
        issueBody: proposed.body,
        issueLabels: config.toolingIssueLabels ?? ["Mgmt"],
        summary: `Create new tooling sub-issue under ${config.toolingEpicIssue}: "${proposed.title}".`,
      }),
    );

    const replyBody = fixResult?.prReplyComment
      ? `${fixResult.prReplyComment} (tracked in ${placeholder})`
      : `Confirmed as a tooling issue (tracked in ${placeholder}): ${triage.evidence}`;
    actions.push(
      buildCommentAction(
        finding,
        replyBody,
        `Reply on PR #${finding.prNumber} noting confirmed tooling issue and linking the new sub-issue under ${config.toolingEpicIssue}.`,
        { parentEpic: config.toolingEpicIssue },
      ),
    );

    if (config.enabledFixOwners.has("tooling")) {
      if (
        fixResult?.canFixDirectly === false ||
        fixResult?.status === "awaiting_conclusion" ||
        fixResult?.status === "escalated"
      ) {
        actions.push(
          PlannedActionSchema.parse({
            kind: "none",
            executed: false,
            targetUrl: finding.url,
            summary: `Tracked under ${config.toolingEpicIssue}; not directly fixable (canFixDirectly=false) — awaiting manual triage & monitoring for further conclusions (${fixResult.reason}).`,
          }),
        );
      } else if (config.toolingFixWorkflowRepo || config.sdkFixWorkflowRepo) {
        actions.push(buildOwnerFixWorkflowAction(finding, triage, config, fixResult));
      } else {
        actions.push(
          PlannedActionSchema.parse({
            kind: "dispatch_fix_agent",
            executed: false,
            targetUrl: finding.url,
            parentEpic: config.toolingEpicIssue,
            summary: `Hand off to Fix Agent to analyze whether confirmed tooling defect in ${fixResult?.targetRepo ?? triage.targetRepo ?? config.monitorRepo ?? finding.repo} can be fixed directly (${triage.fixTarget ?? finding.path ?? "see triage"}).`,
          }),
        );
      }
    }

    return actions;
  }

  if (triage.owner === "codegen") {
    const codegenEpic = config.codegenEpicIssue ?? "Azure/typespec-azure#6492";
    const actions: PlannedAction[] = [];
    const matched = context?.codegenResolution?.matchedIssue;
    const existingIssueUrl = matched?.html_url ?? fixResult?.linkedIssueUrl;

    if (matched) {
      actions.push(
        PlannedActionSchema.parse({
          kind: "create_codegen_subissue",
          executed: false,
          targetUrl: finding.url,
          parentEpic: codegenEpic,
          matchedIssueUrl: matched.html_url,
          issueTitle: matched.title,
          summary: `Matched existing known codegen sub-issue #${matched.number} under ${codegenEpic} (${matched.html_url}); linking existing issue and skipping direct fix for now.`,
        }),
      );
      return actions;
    }

    if (existingIssueUrl) {
      actions.push(
        PlannedActionSchema.parse({
          kind: "create_codegen_subissue",
          executed: false,
          targetUrl: finding.url,
          parentEpic: codegenEpic,
          matchedIssueUrl: existingIssueUrl,
          summary: `Linked existing known codegen issue ${existingIssueUrl}; skipping direct fix for now.`,
        }),
      );
      return actions;
    }

    const proposed = context?.codegenResolution
      ? {
          title: context.codegenResolution.proposedTitle,
          body: context.codegenResolution.proposedBody,
        }
      : buildProposedToolingIssue(finding, triage, codegenEpic);
    actions.push(
      PlannedActionSchema.parse({
        kind: "create_codegen_subissue",
        executed: false,
        targetUrl: finding.url,
        parentEpic: codegenEpic,
        issueTitle: proposed.title,
        issueBody: proposed.body,
        issueLabels: config.codegenIssueLabels ?? ["emitter:typescript", "external:mgmt"],
        summary: `Create new codegen sub-issue under ${codegenEpic}: "${proposed.title}".`,
      }),
    );

    if (config.enabledFixOwners.has("codegen")) {
      if (
        fixResult?.canFixDirectly === false ||
        fixResult?.status === "awaiting_conclusion" ||
        fixResult?.status === "escalated"
      ) {
        actions.push(
          PlannedActionSchema.parse({
            kind: "none",
            executed: false,
            targetUrl: finding.url,
            summary: `Tracked under ${codegenEpic}; not directly fixable (canFixDirectly=false) — awaiting manual triage & monitoring for further conclusions (${fixResult.reason}).`,
          }),
        );
      } else if (config.codegenFixWorkflowRepo) {
        actions.push(buildOwnerFixWorkflowAction(finding, triage, config, fixResult));
      } else {
        actions.push(
          PlannedActionSchema.parse({
            kind: "dispatch_fix_agent",
            executed: false,
            targetUrl: finding.url,
            parentEpic: codegenEpic,
            summary: `Hand off to Fix Agent to analyze whether confirmed codegen defect in ${fixResult?.targetRepo ?? triage.targetRepo ?? "Azure/typespec-azure"} can be fixed directly (${triage.fixTarget ?? finding.path ?? "see triage"}).`,
          }),
        );
      }
    } else {
      actions.push(
        PlannedActionSchema.parse({
          kind: "none",
          executed: false,
          targetUrl: finding.url,
          summary: `Tracked under ${codegenEpic}; owner "codegen" is not yet enabled in ENABLED_FIX_OWNERS for automatic Fix Agent analysis.`,
        }),
      );
    }

    return actions;
  }

  if (config.enabledFixOwners.has(triage.owner)) {
    if (
      fixResult?.canFixDirectly === false ||
      fixResult?.status === "awaiting_conclusion" ||
      fixResult?.status === "escalated"
    ) {
      return [
        PlannedActionSchema.parse({
          kind: "none",
          executed: false,
          targetUrl: finding.url,
          summary: `Not directly fixable (canFixDirectly=false); awaiting manual triage & monitoring for further conclusions (${fixResult.reason}).`,
        }),
      ];
    }

    if (triage.owner === "sdk" || (triage.owner === "spec" && config.specFixWorkflowRepo)) {
      return [buildOwnerFixWorkflowAction(finding, triage, config, fixResult)];
    }

    return [
      PlannedActionSchema.parse({
        kind: "dispatch_fix_agent",
        executed: false,
        targetUrl: finding.url,
        summary: `Dispatch Fix Agent for confirmed ${triage.owner} defect in ${fixResult?.targetRepo ?? triage.targetRepo ?? "positioned repo"} (${triage.fixTarget ?? finding.path ?? "see triage"}).`,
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
  let createdSubIssueUrl: string | undefined;

  for (const action of actions) {
    if (
      action.kind === "create_tooling_subissue" ||
      action.kind === "create_codegen_subissue"
    ) {
      // If deduplication already matched an existing sub-issue, do not create a duplicate.
      if (action.matchedIssueUrl) {
        results.push({ ...action, executed: false, postedUrl: action.matchedIssueUrl });
        continue;
      }

      if (github.createIssue && action.parentEpic && action.issueTitle) {
        const { repo: parentRepo, issueNumber: parentIssueNumber } = parseIssueRef(
          action.parentEpic,
        );
        const created = await github.createIssue(
          parentRepo,
          action.issueTitle,
          action.issueBody ?? action.summary,
          action.issueLabels,
        );
        if (github.addSubIssue) {
          await github.addSubIssue(parentRepo, parentIssueNumber, created.id);
        }
        createdSubIssueUrl = created.html_url;
        results.push({
          ...action,
          executed: true,
          postedUrl: created.html_url,
          summary: `Created sub-issue #${created.number} under ${action.parentEpic}: "${created.title}"`,
        });
        continue;
      }
      results.push(action);
      continue;
    }

    if (action.kind === "reply_pr_comment" && action.replyToCommentId && action.commentBody) {
      const resolvedBody =
        createdSubIssueUrl && action.parentEpic
          ? action.commentBody.replace(
              buildNewSubIssuePlaceholder(action.parentEpic),
              createdSubIssueUrl,
            )
          : action.commentBody;
      const markedBody = resolvedBody.includes(AUTOFIX_COMMENT_MARKER)
        ? resolvedBody
        : `${resolvedBody}\n\n${AUTOFIX_COMMENT_MARKER}`;
      const posted = await github.replyToReviewComment(
        repo,
        prNumber,
        action.replyToCommentId,
        markedBody,
      );
      results.push({
        ...action,
        commentBody: resolvedBody,
        executed: true,
        postedUrl: posted.html_url,
      });
      continue;
    }

    if (action.kind === "comment_pr" && action.commentBody) {
      const resolvedBody =
        createdSubIssueUrl && action.parentEpic
          ? action.commentBody.replace(
              buildNewSubIssuePlaceholder(action.parentEpic),
              createdSubIssueUrl,
            )
          : action.commentBody;
      const markedBody = resolvedBody.includes(AUTOFIX_COMMENT_MARKER)
        ? resolvedBody
        : `${resolvedBody}\n\n${AUTOFIX_COMMENT_MARKER}`;
      const posted = await github.createIssueComment(repo, prNumber, markedBody);
      results.push({
        ...action,
        commentBody: resolvedBody,
        executed: true,
        postedUrl: posted.html_url,
      });
      continue;
    }

    if (
      action.kind === "dispatch_fix_agent" &&
      action.workflowRepo &&
      action.workflowFile &&
      action.workflowRef &&
      action.workflowInputs &&
      github.dispatchWorkflow
    ) {
      if (
        action.workflowInputs.draft_only !== "true" ||
        action.workflowInputs.auto_approve !== "false" ||
        action.workflowInputs.auto_merge !== "false"
      ) {
        throw new Error(
          "Refusing to dispatch SDK fix workflow without draft_only=true, auto_approve=false, auto_merge=false.",
        );
      }
      const dispatched = await github.dispatchWorkflow(
        action.workflowRepo,
        action.workflowFile,
        action.workflowRef,
        action.workflowInputs,
      );
      results.push({
        ...action,
        executed: true,
        postedUrl: dispatched.workflowUrl,
      });
      continue;
    }

    results.push(action);
  }
  return results;
}
