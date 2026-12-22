import {
  DefectOwner,
  FindingLifecycleStatus,
  MonitoredIssueRecord,
  PrStateRecord,
  TriageResult,
} from "./schemas.js";

export interface ProductionMetricsReport {
  totalPrsTracked: number;
  totalFindingsProcessed: number;
  deterministicRuleHits: number;
  byVerdict: Record<TriageResult["verdict"], number>;
  byOwner: Partial<Record<DefectOwner, number>>;
  byLifecycleStatus: Partial<Record<FindingLifecycleStatus, number>>;
  escalationCount: number;
  escalationRatePct: number;
  draftPrDispatchedCount: number;
  monitoredIssuesOpen: number;
  monitoredIssuesClosed: number;
  missedFindingAuditSample: Array<{
    prNumber: number;
    findingId: string;
    verdict: "false_positive" | "no_issue";
    evidence: string;
  }>;
}

export function computeProductionMetrics(
  prStates: PrStateRecord[],
  monitoredIssues: MonitoredIssueRecord[],
  auditSampleSize = 10,
): ProductionMetricsReport {
  const byVerdict: Record<TriageResult["verdict"], number> = {
    confirmed_issue: 0,
    false_positive: 0,
    no_issue: 0,
    undetermined: 0,
  };
  const byOwner: Partial<Record<DefectOwner, number>> = {};
  const byLifecycleStatus: Partial<Record<FindingLifecycleStatus, number>> = {};

  let totalFindingsProcessed = 0;
  let deterministicRuleHits = 0;
  let escalationCount = 0;
  let draftPrDispatchedCount = 0;
  const auditCandidates: ProductionMetricsReport["missedFindingAuditSample"] = [];

  for (const pr of prStates) {
    for (const [findingId, triage] of Object.entries(pr.triageResults)) {
      totalFindingsProcessed++;
      byVerdict[triage.verdict]++;
      byOwner[triage.owner] = (byOwner[triage.owner] ?? 0) + 1;
      if (triage.evidence.startsWith("[Rule deterministic:")) {
        deterministicRuleHits++;
      }
      if (triage.needsHumanEscalation) {
        escalationCount++;
      }
      const status = pr.findingStatuses?.[findingId];
      if (status) {
        byLifecycleStatus[status] = (byLifecycleStatus[status] ?? 0) + 1;
      }
      const fix = pr.fixResults[findingId];
      if (fix?.status === "dispatched" || fix?.draftPrUrl) {
        draftPrDispatchedCount++;
      }
      if (triage.verdict === "false_positive" || triage.verdict === "no_issue") {
        auditCandidates.push({
          prNumber: pr.prNumber,
          findingId,
          verdict: triage.verdict,
          evidence: triage.evidence.slice(0, 140),
        });
      }
    }
  }

  const monitoredIssuesOpen = monitoredIssues.filter((i) => i.issueState === "open").length;
  const monitoredIssuesClosed = monitoredIssues.filter((i) => i.issueState === "closed").length;
  const escalationRatePct =
    totalFindingsProcessed > 0
      ? Number(((escalationCount / totalFindingsProcessed) * 100).toFixed(1))
      : 0;

  return {
    totalPrsTracked: prStates.length,
    totalFindingsProcessed,
    deterministicRuleHits,
    byVerdict,
    byOwner,
    byLifecycleStatus,
    escalationCount,
    escalationRatePct,
    draftPrDispatchedCount,
    monitoredIssuesOpen,
    monitoredIssuesClosed,
    missedFindingAuditSample: auditCandidates.slice(-auditSampleSize),
  };
}

export function formatProductionMetrics(report: ProductionMetricsReport): string {
  const detPct =
    report.totalFindingsProcessed > 0
      ? ((report.deterministicRuleHits / report.totalFindingsProcessed) * 100).toFixed(1)
      : "0.0";
  const lines = [
    "=== Azure SDK Autofix — Production Metrics & Audit Report ===",
    `PRs tracked:            ${report.totalPrsTracked}`,
    `Findings processed:     ${report.totalFindingsProcessed}`,
    `Deterministic pre-hits: ${report.deterministicRuleHits} (${detPct}%)`,
    `Human escalations:      ${report.escalationCount} (${report.escalationRatePct}%)`,
    `Fix workflows/DraftPRs: ${report.draftPrDispatchedCount}`,
    `Monitored issues:       ${report.monitoredIssuesOpen} open, ${report.monitoredIssuesClosed} closed`,
    "",
    "Verdicts:",
    `  confirmed_issue: ${report.byVerdict.confirmed_issue}`,
    `  false_positive:  ${report.byVerdict.false_positive}`,
    `  no_issue:        ${report.byVerdict.no_issue}`,
    `  undetermined:    ${report.byVerdict.undetermined}`,
  ];

  const ownerEntries = Object.entries(report.byOwner);
  if (ownerEntries.length > 0) {
    lines.push("", "Owners:");
    for (const [owner, count] of ownerEntries) {
      lines.push(`  ${owner}: ${count}`);
    }
  }

  const statusEntries = Object.entries(report.byLifecycleStatus);
  if (statusEntries.length > 0) {
    lines.push("", "Lifecycle Statuses:");
    for (const [status, count] of statusEntries) {
      lines.push(`  ${status}: ${count}`);
    }
  }

  if (report.missedFindingAuditSample.length > 0) {
    lines.push("", "Recent false_positive / no_issue sample (weekly missed-finding spot-check):");
    for (const item of report.missedFindingAuditSample) {
      lines.push(`  - PR #${item.prNumber} ${item.findingId} [${item.verdict}]: ${item.evidence}`);
    }
  }

  return lines.join("\n");
}
