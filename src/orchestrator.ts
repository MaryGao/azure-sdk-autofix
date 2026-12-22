import {
  buildFollowUpActions,
  executeFollowUpActions,
  FollowUpContext,
  GitHubActionWriter,
} from "./triage/actions.js";
import { AppConfig } from "./config.js";
import {
  checkMonitoredIssues,
  createMonitoredIssueRecord,
  IssueConclusionUpdate,
  IssueMonitorReader,
} from "./fix/monitor.js";
import { FixContextReader, prepareFixContext } from "./fix/runner.js";
import { FoundryAgentClient } from "./foundry.js";
import { GitHubClient, PullRequestSummary } from "./github.js";
import { getLanguageProfile } from "./languages.js";
import {
  DefectOwner,
  FixDispatchResult,
  PlannedAction,
  ReviewFinding,
  SpecBreakingChangeCheck,
  TriageResult,
} from "./schemas.js";
import { evaluateDeterministicTriageRule } from "./triage/rules.js";
import { checkSpecBreakingChangeApproval, SpecPrReader } from "./triage/spec-approval.js";
import { StateStore } from "./state.js";
import { resolveToolingSubIssue, ToolingSubIssueReader } from "./triage/tooling.js";
import { enrichTriageContext, TriageToolReader } from "./triage/tools.js";

export interface FailedFinding {
  findingId: string;
  error: string;
}

export interface PrRunSummary {
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  headShaChanged: boolean;
  totalFindings: number;
  newFindings: number;
  retriagedFindings: number;
  postGithubActions: boolean;
  triaged: TriageResult[];
  fixes: FixDispatchResult[];
  failedFindings: FailedFinding[];
}

const FIXABLE_OWNERS = new Set<DefectOwner>(["spec", "codegen", "sdk", "tooling"]);

export function shouldDispatchFix(
  triage: TriageResult,
  enabledFixOwners: Set<DefectOwner>,
): { allowed: boolean; reason: string } {
  if (triage.verdict !== "confirmed_issue") {
    return { allowed: false, reason: `Verdict is "${triage.verdict}", not "confirmed_issue".` };
  }
  if (triage.needsHumanEscalation) {
    return {
      allowed: false,
      reason: triage.escalationReason ?? "Triage marked finding for human escalation.",
    };
  }
  if (!FIXABLE_OWNERS.has(triage.owner)) {
    return { allowed: false, reason: `Defect owner is ${triage.owner}.` };
  }
  if (!enabledFixOwners.has(triage.owner)) {
    return {
      allowed: false,
      reason: `Owner "${triage.owner}" is not enabled in ENABLED_FIX_OWNERS.`,
    };
  }
  return { allowed: true, reason: "Eligible for Fix Agent root-cause analysis and draft-PR preparation." };
}

export class PrMonitorOrchestrator {
  constructor(
    private readonly config: AppConfig,
    private readonly github: Pick<
      GitHubClient,
      "listOpenJsAutoPrs" | "getPullRequest" | "getPrContext" | "collectPrFindings"
    > &
      Partial<GitHubActionWriter> &
      Partial<ToolingSubIssueReader> &
      Partial<Pick<SpecPrReader, "listCommitPullRequests">> &
      Partial<IssueMonitorReader> &
      TriageToolReader &
      FixContextReader,
    private readonly foundry: FoundryAgentClient,
    private readonly state: StateStore,
  ) {}

  async processPr(pr: PullRequestSummary): Promise<PrRunSummary> {
    const languageProfile = getLanguageProfile(this.config.sdkLanguage ?? this.config.monitorRepo);
    if (!languageProfile.isMgmtAutoPr(pr)) {
      return {
        prNumber: pr.number,
        prTitle: pr.title,
        prUrl: pr.url,
        headSha: pr.headSha,
        headShaChanged: false,
        totalFindings: 0,
        newFindings: 0,
        retriagedFindings: 0,
        postGithubActions: this.config.postGithubActions,
        triaged: [],
        fixes: [],
        failedFindings: [],
      };
    }

    await this.state.init?.();
    const previousState = await this.state.getPrState(pr.number);
    const headShaChanged = Boolean(previousState && previousState.headSha !== pr.headSha);
    const previouslyProcessedIds = new Set(previousState?.processedFindingIds ?? []);

    const findings = await this.github.collectPrFindings(this.config.monitorRepo, pr);
    const findingsToProcess: ReviewFinding[] = [];
    for (const finding of findings) {
      const processed = await this.state.hasProcessedFinding(
        pr.number,
        finding.findingId,
        pr.headSha,
      );
      if (!processed) {
        findingsToProcess.push(finding);
      }
    }

    const retriagedFindings = findingsToProcess.filter((finding) =>
      previouslyProcessedIds.has(finding.findingId),
    ).length;

    const triaged: TriageResult[] = [];
    const fixes: FixDispatchResult[] = [];
    const failedFindings: FailedFinding[] = [];

    if (findingsToProcess.length === 0) {
      await this.state.touchPr(pr.number, pr.headSha);
      await this.state.save();
      return {
        prNumber: pr.number,
        prTitle: pr.title,
        prUrl: pr.url,
        headSha: pr.headSha,
        headShaChanged,
        totalFindings: findings.length,
        newFindings: 0,
        retriagedFindings: 0,
        postGithubActions: this.config.postGithubActions,
        triaged,
        fixes,
        failedFindings,
      };
    }

    const context = await this.github.getPrContext(this.config.monitorRepo, pr);

    for (const finding of findingsToProcess) {
      try {
        const deterministicMatch =
          this.config.enableDeterministicTriageRules !== false
            ? evaluateDeterministicTriageRule(finding, context)
            : undefined;
        let triage: TriageResult;
        if (deterministicMatch) {
          triage = deterministicMatch.result;
        } else {
          const enrichedContext = await enrichTriageContext(finding, context, {
            getFileContent: this.github.getFileContent?.bind(this.github),
            listPrReviewComments: this.github.listPrReviewComments?.bind(this.github),
            getPullRequest: this.github.getPullRequest.bind(this.github),
            listCommitPullRequests: this.github.listCommitPullRequests?.bind(this.github),
          });
          triage = await this.foundry.triageFinding(finding, enrichedContext);
        }
        const followUpContext: FollowUpContext = {};
        const dedupJudge = this.foundry.judgeDuplicateSubIssue?.bind(this.foundry);

        // Read-only dedup lookup BEFORE Fix Agent dispatch: if a known sub-issue already exists,
        // link to it and treat it as not directly fixed for now.
        if (
          ((triage.verdict === "confirmed_issue" && triage.owner === "tooling") ||
            triage.verdict === "false_positive") &&
          this.github.listSubIssues
        ) {
          followUpContext.toolingResolution = await resolveToolingSubIssue(
            finding,
            triage,
            this.config.toolingEpicIssue,
            { listSubIssues: this.github.listSubIssues.bind(this.github) },
            undefined,
            dedupJudge,
          );
        }

        if (
          triage.verdict === "confirmed_issue" &&
          triage.owner === "codegen" &&
          this.github.listSubIssues
        ) {
          followUpContext.codegenResolution = await resolveToolingSubIssue(
            finding,
            triage,
            this.config.codegenEpicIssue,
            { listSubIssues: this.github.listSubIssues.bind(this.github) },
            undefined,
            dedupJudge,
          );
        }

        const matchedExistingIssue =
          followUpContext.toolingResolution?.matchedIssue ??
          followUpContext.codegenResolution?.matchedIssue;

        const gate = shouldDispatchFix(triage, this.config.enabledFixOwners);
        let fixResult: FixDispatchResult;
        if (matchedExistingIssue) {
          fixResult = {
            findingId: finding.findingId,
            status: "awaiting_conclusion",
            owner: triage.owner,
            canFixDirectly: false,
            linkedIssueUrl: matchedExistingIssue.html_url,
            reason: `Matched existing known issue ${matchedExistingIssue.html_url} (#${matchedExistingIssue.number}); linking existing issue and monitoring for manual triage conclusions.`,
          };
        } else if (gate.allowed) {
          const fixContext = await prepareFixContext(finding, triage, context, {
            getFileContent: this.github.getFileContent
              ? this.github.getFileContent.bind(this.github)
              : undefined,
          });
          fixResult = await this.foundry.dispatchFix(finding, triage, fixContext);
          if (fixResult.canFixDirectly === false && fixResult.status === "dispatched") {
            fixResult = { ...fixResult, status: "awaiting_conclusion" };
          }
        } else {
          const escalationSuffix = triage.needsHumanEscalation
            ? ` (cc ${this.config.escalationMention})`
            : "";
          fixResult = {
            findingId: finding.findingId,
            status: triage.needsHumanEscalation ? "escalated" : "skipped",
            owner: triage.owner,
            reason: `${gate.reason}${escalationSuffix}`,
          };
        }

        // Read-only spec-level breaking-change approval check for service_team findings.
        let specApproval: SpecBreakingChangeCheck | undefined;
        if (triage.owner === "service_team") {
          specApproval = await checkSpecBreakingChangeApproval(
            pr.body,
            {
              getPullRequest: this.github.getPullRequest.bind(this.github),
              listCommitPullRequests: this.github.listCommitPullRequests
                ? this.github.listCommitPullRequests.bind(this.github)
                : async () => [],
            },
            languageProfile.language,
          );
          followUpContext.specApproval = specApproval;
        }

        const planned = buildFollowUpActions(
          finding,
          triage,
          this.config,
          fixResult,
          followUpContext,
        );
        let executedActions: PlannedAction[] = planned;
        if (
          this.config.postGithubActions &&
          this.github.replyToReviewComment &&
          this.github.createIssueComment
        ) {
          executedActions = await executeFollowUpActions(
            this.config.monitorRepo,
            pr.number,
            planned,
            {
              replyToReviewComment: this.github.replyToReviewComment.bind(this.github),
              createIssueComment: this.github.createIssueComment.bind(this.github),
              createIssue: this.github.createIssue
                ? this.github.createIssue.bind(this.github)
                : undefined,
              addSubIssue: this.github.addSubIssue
                ? this.github.addSubIssue.bind(this.github)
                : undefined,
              dispatchWorkflow: this.github.dispatchWorkflow
                ? this.github.dispatchWorkflow.bind(this.github)
                : undefined,
            },
            true,
          );
        }

        const createdOrMatchedIssueUrl =
          executedActions.find(
            (action) =>
              (action.kind === "create_tooling_subissue" ||
                action.kind === "create_codegen_subissue") &&
              (action.postedUrl || action.matchedIssueUrl),
          )?.postedUrl ??
          followUpContext.toolingResolution?.matchedIssue?.html_url ??
          followUpContext.codegenResolution?.matchedIssue?.html_url ??
          fixResult.linkedIssueUrl;

        fixResult = {
          ...fixResult,
          ...(createdOrMatchedIssueUrl ? { linkedIssueUrl: createdOrMatchedIssueUrl } : {}),
          ...(specApproval ? { specApproval } : {}),
          actions: executedActions,
        };

        // Register non-directly-fixable issues for ongoing conclusion monitoring.
        if (
          (fixResult.canFixDirectly === false || fixResult.status === "awaiting_conclusion") &&
          fixResult.linkedIssueUrl &&
          /\/issues\/\d+$/.test(fixResult.linkedIssueUrl)
        ) {
          await this.state.trackMonitoredIssue(
            createMonitoredIssueRecord({
              issueUrl: fixResult.linkedIssueUrl,
              owner: triage.owner,
              sourcePrNumber: pr.number,
              findingId: finding.findingId,
              reason: fixResult.reason,
              initialCommentCount: matchedExistingIssue?.comments ?? 0,
            }),
          );
        }

        await this.state.recordFindingResult(
          pr.number,
          pr.headSha,
          finding.findingId,
          triage,
          fixResult,
        );
        await this.state.save();

        triaged.push(triage);
        fixes.push(fixResult);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[PR #${pr.number}] Failed to process finding ${finding.findingId}: ${message}`);
        failedFindings.push({ findingId: finding.findingId, error: message });
      }
    }

    // If all findings failed on a brand new PR or headSha change, still record lastCheckedAt without marking failed findings processed.
    if (triaged.length === 0) {
      await this.state.touchPr(pr.number, pr.headSha);
      await this.state.save();
    }

    return {
      prNumber: pr.number,
      prTitle: pr.title,
      prUrl: pr.url,
      headSha: pr.headSha,
      headShaChanged,
      totalFindings: findings.length,
      newFindings: findingsToProcess.length,
      retriagedFindings,
      postGithubActions: this.config.postGithubActions,
      triaged,
      fixes,
      failedFindings,
    };
  }

  async processPrByNumber(prNumber: number): Promise<PrRunSummary> {
    const pr = await this.github.getPullRequest(this.config.monitorRepo, prNumber);
    return this.processPr(pr);
  }

  async checkMonitoredIssueUpdates(): Promise<IssueConclusionUpdate[]> {
    if (!this.github.getIssue || !this.github.listIssueComments) {
      return [];
    }
    const updates = await checkMonitoredIssues(this.state, {
      getIssue: this.github.getIssue.bind(this.github),
      listIssueComments: this.github.listIssueComments.bind(this.github),
    });

    if (this.config.postGithubActions && this.github.createIssueComment) {
      for (const update of updates) {
        if (update.decision.prUpdateComment) {
          try {
            await this.github.createIssueComment(
              this.config.monitorRepo,
              update.record.sourcePrNumber,
              update.decision.prUpdateComment,
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.error(
              `[PR #${update.record.sourcePrNumber}] Failed to post monitored-issue update for ${update.record.issueUrl}: ${msg}`,
            );
          }
        }
      }
    }

    return updates;
  }

  async runSweep(): Promise<PrRunSummary[]> {
    await this.state.init?.();
    const prs = await this.github.listOpenJsAutoPrs(
      this.config.monitorRepo,
      this.config.monitorPrLimit,
      this.config.monitorPrMaxAgeDays,
    );
    const summaries: PrRunSummary[] = [];

    for (const pr of prs) {
      try {
        summaries.push(await this.processPr(pr));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[PR #${pr.number}] Failed to process: ${message}`);
      }
    }

    return summaries;
  }

  async runMonitorLoop(signal?: AbortSignal): Promise<void> {
    console.log(
      `Starting long-running JS AutoPR monitor on ${this.config.monitorRepo} (interval=${this.config.monitorIntervalMs}ms, dryRun=${this.config.dryRun}, postGithubActions=${this.config.postGithubActions})`,
    );

    while (!signal?.aborted) {
      const startedAt = new Date().toISOString();
      try {
        const summaries = await this.runSweep();
        for (const summary of summaries) {
          console.log(formatSummary(summary));
        }
        const newCount = summaries.reduce((sum, item) => sum + item.newFindings, 0);
        const failedCount = summaries.reduce((sum, item) => sum + item.failedFindings.length, 0);
        console.log(
          `[${startedAt}] Sweep complete: ${summaries.length} open JS AutoPRs checked, ${newCount} new/retriaged findings processed${failedCount > 0 ? `, ${failedCount} failed` : ""}.`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[${startedAt}] Monitor sweep failed: ${message}`);
      }

      const updates = await this.checkMonitoredIssueUpdates();
      if (updates.length > 0) {
        for (const update of updates) {
          console.log(
            `[MONITORED ISSUE UPDATE] ${update.record.issueUrl} (state=${update.record.issueState}, newComments=${update.newComments.length})`,
          );
        }
      }

      if (signal?.aborted) {
        break;
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.config.monitorIntervalMs);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}

export function formatSummary(summary: PrRunSummary): string {
  const modeLabel = summary.postGithubActions
    ? "LIVE (GitHub actions applied)"
    : "PREVIEW (no GitHub comments posted; pass --apply or POST_GITHUB_ACTIONS=true to post)";
  const retriageNote =
    summary.retriagedFindings > 0 ? `, ${summary.retriagedFindings} re-triaged on headSha change` : "";
  const lines = [
    `PR #${summary.prNumber}: ${summary.prTitle}`,
    `  URL: ${summary.prUrl}`,
    `  Head SHA: ${summary.headSha.slice(0, 12)}${summary.headShaChanged ? " (updated)" : ""}`,
    `  Mode: ${modeLabel}`,
    `  Findings: ${summary.totalFindings} total, ${summary.newFindings} to process${retriageNote}`,
  ];

  if (summary.triaged.length === 0 && summary.failedFindings.length === 0) {
    lines.push("  Actions: none (no new findings)");
    return lines.join("\n");
  }

  if (summary.triaged.length > 0) {
    lines.push("  Action Summary:");
    for (const triage of summary.triaged) {
      const fix = summary.fixes.find((item) => item.findingId === triage.findingId);
      lines.push(
        `  - ${triage.findingId}: verdict=${triage.verdict} owner=${triage.owner} escalation=${triage.needsHumanEscalation}`,
      );
      if (fix?.specApproval) {
        lines.push(
          `      [SPEC CHECK] status=${fix.specApproval.status} severity=${fix.specApproval.severity} | ${fix.specApproval.summary}`,
        );
      }
      if (fix?.rootCauseAnalysis) {
        const fixableTag =
          fix.canFixDirectly !== undefined ? ` (canFixDirectly=${fix.canFixDirectly})` : "";
        lines.push(`      [FIX ANALYSIS]${fixableTag} ${fix.rootCauseAnalysis}`);
      }
      if (fix?.edits && fix.edits.length > 0) {
        const files = Array.from(new Set(fix.edits.map((e) => e.path))).join(", ");
        lines.push(`      [FIX EDITS] ${fix.edits.length} edit(s) targeting: ${files}`);
      }
      const actions = fix?.actions ?? [];
      for (const action of actions) {
        const stateTag = action.executed ? "APPLIED" : "PLANNED";
        lines.push(`      [${stateTag} ${action.kind}] ${action.summary}`);
        if (action.matchedIssueUrl) {
          lines.push(`        Matched Issue: ${action.matchedIssueUrl}`);
        } else if (action.issueTitle) {
          lines.push(`        Proposed Issue Title: ${action.issueTitle}`);
        }
        if (action.workflowRepo && action.workflowFile) {
          lines.push(
            `        Workflow: ${action.workflowRepo}/${action.workflowFile}@${action.workflowRef ?? "main"} (draft_only=${action.workflowInputs?.draft_only ?? "true"})`,
          );
        }
        if (action.commentBody) {
          const preview = action.commentBody.replace(/\r?\n/g, " | ");
          lines.push(`        Comment: ${preview}`);
        }
        if (action.postedUrl) {
          lines.push(`        Posted: ${action.postedUrl}`);
        }
      }
    }
  }

  if (summary.failedFindings.length > 0) {
    lines.push("  Failed Findings (will retry on next sweep):");
    for (const failure of summary.failedFindings) {
      lines.push(`  - ${failure.findingId}: ${failure.error}`);
    }
  }

  return lines.join("\n");
}

export type { ReviewFinding };
