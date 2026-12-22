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

export interface PrRunSummary {
  prNumber: number;
  prTitle: string;
  prUrl: string;
  totalFindings: number;
  newFindings: number;
  postGithubActions: boolean;
  triaged: TriageResult[];
  fixes: FixDispatchResult[];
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
    const findings = await this.github.collectPrFindings(this.config.monitorRepo, pr);
    const newFindings = findings.filter(
      (finding) => !this.state.hasProcessedFinding(pr.number, finding.findingId),
    );

    const triaged: TriageResult[] = [];
    const fixes: FixDispatchResult[] = [];

    if (newFindings.length === 0) {
      this.state.touchPr(pr.number, pr.headSha);
      this.state.save();
      return {
        prNumber: pr.number,
        prTitle: pr.title,
        prUrl: pr.url,
        totalFindings: findings.length,
        newFindings: 0,
        postGithubActions: this.config.postGithubActions,
        triaged,
        fixes,
      };
    }

    const context = await this.github.getPrContext(this.config.monitorRepo, pr);

    for (const finding of newFindings) {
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

      this.state.recordFindingResult(pr.number, pr.headSha, finding.findingId, triage, fixResult);
      this.state.save();
    }

    return {
      prNumber: pr.number,
      prTitle: pr.title,
      prUrl: pr.url,
      totalFindings: findings.length,
      newFindings: newFindings.length,
      postGithubActions: this.config.postGithubActions,
      triaged,
      fixes,
    };
  }

  async processPrByNumber(prNumber: number): Promise<PrRunSummary> {
    const pr = await this.github.getPullRequest(this.config.monitorRepo, prNumber);
    return this.processPr(pr);
  }

  async runSweep(): Promise<PrRunSummary[]> {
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
      `Starting long-running JS AutoPR monitor on ${this.config.monitorRepo} (interval=${this.config.monitorIntervalMs}ms, dryRun=${this.config.dryRun})`,
    );

    while (!signal?.aborted) {
      const startedAt = new Date().toISOString();
      const summaries = await this.runSweep();
      const newCount = summaries.reduce((sum, item) => sum + item.newFindings, 0);
      console.log(
        `[${startedAt}] Sweep complete: ${summaries.length} open JS AutoPRs checked, ${newCount} new findings processed.`,
      );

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
  const lines = [
    `PR #${summary.prNumber}: ${summary.prTitle}`,
    `  URL: ${summary.prUrl}`,
    `  Mode: ${modeLabel}`,
    `  Findings: ${summary.totalFindings} total, ${summary.newFindings} new`,
  ];

  if (summary.triaged.length === 0) {
    lines.push("  Actions: none (no new findings)");
    return lines.join("\n");
  }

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
  return lines.join("\n");
}

export type { ReviewFinding };
