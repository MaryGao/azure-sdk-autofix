import { GitHubClient, parseIssueRef } from "../github.js";
import { DefectOwner, MonitoredIssueRecord, MonitoredIssueRecordSchema } from "../schemas.js";
import { StateStore } from "../state.js";

export type IssueMonitorReader = Pick<GitHubClient, "getIssue" | "listIssueComments">;

export interface IssueConclusionUpdate {
  record: MonitoredIssueRecord;
  newComments: Array<{ author: string; body: string; createdAt: string; url: string }>;
  stateChanged: boolean;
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
        updates.push({
          record: updated,
          newComments: newComments.map((c) => ({
            author: c.author,
            body: c.body,
            createdAt: c.createdAt,
            url: c.url,
          })),
          stateChanged,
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
