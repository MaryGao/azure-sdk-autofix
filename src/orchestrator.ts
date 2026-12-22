import {
  buildFollowUpActions,
  executeFollowUpActions,
  GitHubActionWriter,
} from "./actions.js";
import { AppConfig } from "./config.js";
import { FoundryAgentClient } from "./foundry.js";
import { GitHubClient, PullRequestSummary } from "./github.js";
import {
  DefectOwner,
  FixDispatchResult,
  PlannedAction,
  ReviewFinding,
  TriageResult,
} from "./schemas.js";
import { StateStore } from "./state.js";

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
  if (
    triage.owner === "unknown" ||
    triage.owner === "none" ||
    triage.owner === "service_team"
  ) {
    return { allowed: false, reason: `Defect owner is ${triage.owner}.` };
  }
  if (!enabledFixOwners.has(triage.owner)) {
    return {
      allowed: false,
      reason: `Owner "${triage.owner}" is not enabled in ENABLED_FIX_OWNERS.`,
    };
  }
  return { allowed: true, reason: "Eligible for Fix Agent dispatch." };
}

export class PrMonitorOrchestrator {
  constructor(
    private readonly config: AppConfig,
    private readonly github: Pick<
      GitHubClient,
      "listOpenJsAutoPrs" | "getPullRequest" | "getPrContext" | "collectPrFindings"
    > &
      Partial<GitHubActionWriter>,
    private readonly foundry: FoundryAgentClient,
    private readonly state: StateStore,
  ) {}

  async processPr(pr: PullRequestSummary): Promise<PrRunSummary> {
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
        const triage = await this.foundry.triageFinding(finding, context);
        triaged.push(triage);

        const gate = shouldDispatchFix(triage, this.config.enabledFixOwners);
        let fixResult: FixDispatchResult;
        if (gate.allowed) {
          fixResult = await this.foundry.dispatchFix(finding, triage, context);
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

        const planned = buildFollowUpActions(finding, triage, this.config, fixResult);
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
            },
            true,
          );
        }

        fixResult = { ...fixResult, actions: executedActions };
        fixes.push(fixResult);

        await this.state.recordFindingResult(
          pr.number,
          pr.headSha,
          finding.findingId,
          triage,
          fixResult,
        );
        await this.state.save();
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

  async runSweep(): Promise<PrRunSummary[]> {
    await this.state.init?.();
    const prs = await this.github.listOpenJsAutoPrs(
      this.config.monitorRepo,
      this.config.monitorPrLimit,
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
      const actions = fix?.actions ?? [];
      for (const action of actions) {
        const stateTag = action.executed ? "APPLIED" : "PLANNED";
        lines.push(`      [${stateTag} ${action.kind}] ${action.summary}`);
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
