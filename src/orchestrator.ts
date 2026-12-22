import { AppConfig } from "./config.js";
import { FoundryAgentClient } from "./foundry.js";
import { GitHubClient, PullRequestSummary } from "./github.js";
import { DefectOwner, FixDispatchResult, ReviewFinding, TriageResult } from "./schemas.js";
import { StateStore } from "./state.js";

export interface PrRunSummary {
  prNumber: number;
  prTitle: string;
  totalFindings: number;
  newFindings: number;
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
    >,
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
        totalFindings: findings.length,
        newFindings: 0,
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
      fixes.push(fixResult);

      this.state.recordFindingResult(pr.number, pr.headSha, finding.findingId, triage, fixResult);
      this.state.save();
    }

    return {
      prNumber: pr.number,
      prTitle: pr.title,
      totalFindings: findings.length,
      newFindings: newFindings.length,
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
  const lines = [
    `PR #${summary.prNumber}: ${summary.prTitle}`,
    `  Findings: ${summary.totalFindings} total, ${summary.newFindings} new`,
  ];
  for (const triage of summary.triaged) {
    const fix = summary.fixes.find((item) => item.findingId === triage.findingId);
    lines.push(
      `  - ${triage.findingId}: verdict=${triage.verdict} owner=${triage.owner} fix=${fix?.status ?? "none"} (${fix?.reason ?? triage.evidence})`,
    );
  }
  return lines.join("\n");
}

export type { ReviewFinding };
