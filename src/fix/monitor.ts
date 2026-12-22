import { AUTOFIX_COMMENT_MARKER, GitHubClient, parseIssueRef } from "../github.js";
import {
  DefectOwner,
  FindingLifecycleStatus,
  MonitoredIssueRecord,
  MonitoredIssueRecordSchema,
} from "../schemas.js";
import { StateStore } from "../state.js";

export type IssueMonitorReader = Pick<GitHubClient, "getIssue" | "listIssueComments">;

export type IssueConclusionKind =
  | "resolved_fixed"
  | "approved_to_fix"
  | "wont_fix"
  | "still_discussing";

export interface IssueConclusionDecision {
  kind: IssueConclusionKind;
  nextFindingStatus: FindingLifecycleStatus;
  summary: string;
  prUpdateComment?: string;
}

export interface IssueConclusionUpdate {
  record: MonitoredIssueRecord;
  newComments: Array<{ author: string; body: string; createdAt: string; url: string }>;
  stateChanged: boolean;
  decision: IssueConclusionDecision;
}

const WONT_FIX_PATTERNS = [
  /\b(?:won'?t\s*fix|by\s+design|expected\s+behavior|not\s+a\s+bug|closing\s+as\s+not\s+planned|false\s+positive)\b/i,
];

const APPROVED_TO_FIX_PATTERNS = [
  /\b(?:please\s+(?:fix|proceed|open\s+a\s+pr)|approved\s+to\s+fix|go\s+ahead\s+(?:and|with)\s+(?:the\s+)?fix|lgtm\s+to\s+fix|confirmed\s+fix\s+direction|ready\s+to\s+fix)\b/i,
];

export function classifyIssueConclusion(
  record: MonitoredIssueRecord,
  newComments: Array<{ author: string; body: string; createdAt: string; url: string }>,
  stateChanged: boolean,
): IssueConclusionDecision {
  const combinedNewText = newComments.map((c) => c.body).join("\n");
  const latestComment = newComments[newComments.length - 1];
  const latestLink = latestComment?.url ?? record.issueUrl;

  if (WONT_FIX_PATTERNS.some((p) => p.test(combinedNewText))) {
    return {
      kind: "wont_fix",
      nextFindingStatus: "resolved",
      summary: `Tracked issue ${record.issueUrl} concluded as won't-fix / by-design.`,
      prUpdateComment:
        `${AUTOFIX_COMMENT_MARKER}\n` +
        `Update from tracked issue ${record.issueUrl}: maintainers concluded this is **by design / won't fix** (${latestLink}). Marking finding \`${record.findingId}\` as resolved.`,
    };
  }

  if (record.issueState === "closed" && stateChanged) {
    return {
      kind: "resolved_fixed",
      nextFindingStatus: "resolved",
      summary: `Tracked issue ${record.issueUrl} was closed.`,
      prUpdateComment:
        `${AUTOFIX_COMMENT_MARKER}\n` +
        `Update from tracked issue ${record.issueUrl}: the tracking issue has been **closed** (${latestLink}). Marking finding \`${record.findingId}\` as resolved.`,
    };
  }

  if (APPROVED_TO_FIX_PATTERNS.some((p) => p.test(combinedNewText))) {
    return {
      kind: "approved_to_fix",
      nextFindingStatus: "ready_to_fix",
      summary: `Maintainer approved fix direction on ${record.issueUrl}; transitioning finding ${record.findingId} to ready_to_fix.`,
      prUpdateComment:
        `${AUTOFIX_COMMENT_MARKER}\n` +
        `Update from tracked issue ${record.issueUrl}: maintainers confirmed a fix direction (${latestLink}). Finding \`${record.findingId}\` is now marked **ready_to_fix**.`,
    };
  }

  return {
    kind: "still_discussing",
    nextFindingStatus: "awaiting_conclusion",
    summary: `New activity on ${record.issueUrl} (${newComments.length} new comment(s)); continuing to monitor.`,
  };
}

export function createMonitoredIssueRecord(params: {
  issueUrl: string;
  owner: DefectOwner;
  sourcePrNumber: number;
  findingId: string;
  reason: string;
  initialCommentCount?: number;
}): MonitoredIssueRecord {
  const { repo, issueNumber } = parseIssueRef(params.issueUrl);
  return MonitoredIssueRecordSchema.parse({
    issueUrl: params.issueUrl,
    repo,
    issueNumber,
    owner: params.owner,
    sourcePrNumber: params.sourcePrNumber,
    findingId: params.findingId,
    reason: params.reason,
    lastCheckedAt: new Date().toISOString(),
    lastCommentCount: params.initialCommentCount ?? 0,
    issueState: "open",
    hasNewConclusion: false,
  });
}

export async function checkMonitoredIssues(
  state: StateStore,
  github: IssueMonitorReader,
): Promise<IssueConclusionUpdate[]> {
  const tracked = await state.listMonitoredIssues();
  const updates: IssueConclusionUpdate[] = [];

  for (const record of tracked) {
    try {
      const issue = await github.getIssue(record.repo, record.issueNumber);
      const comments = await github.listIssueComments(record.repo, record.issueNumber);
      const normalizedState: "open" | "closed" = issue.state === "closed" ? "closed" : "open";
      const stateChanged = normalizedState !== record.issueState;
      const newComments =
        comments.length > record.lastCommentCount
          ? comments.slice(record.lastCommentCount)
          : [];
      const hasNewConclusion = stateChanged || newComments.length > 0;

      const updated: MonitoredIssueRecord = MonitoredIssueRecordSchema.parse({
        ...record,
        lastCheckedAt: new Date().toISOString(),
        lastCommentCount: comments.length,
        issueState: normalizedState,
        hasNewConclusion,
      });

      await state.trackMonitoredIssue(updated);

      if (hasNewConclusion) {
        const mappedComments = newComments.map((c) => ({
          author: c.author,
          body: c.body,
          createdAt: c.createdAt,
          url: c.url,
        }));
        const decision = classifyIssueConclusion(updated, mappedComments, stateChanged);
        if (state.updateFindingStatus) {
          await state.updateFindingStatus(
            updated.sourcePrNumber,
            updated.findingId,
            decision.nextFindingStatus,
          );
        }
        updates.push({
          record: updated,
          newComments: mappedComments,
          stateChanged,
          decision,
        });
      }
    } catch {
      // Keep existing record on transient error so next sweep retries.
    }
  }

  if (tracked.length > 0) {
    await state.save();
  }

  return updates;
}
