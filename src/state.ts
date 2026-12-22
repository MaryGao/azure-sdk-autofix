import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  FixDispatchResult,
  MonitoredIssueRecord,
  MonitorState,
  MonitorStateSchema,
  PrStateRecord,
  TriageResult,
} from "./schemas.js";

export interface StateStore {
  getPrState(prNumber: number): PrStateRecord | undefined;
  hasProcessedFinding(prNumber: number, findingId: string): boolean;
  recordFindingResult(
    prNumber: number,
    headSha: string,
    findingId: string,
    triage: TriageResult,
    fix?: FixDispatchResult,
  ): void;
  touchPr(prNumber: number, headSha: string): void;
  trackMonitoredIssue(record: MonitoredIssueRecord): void;
  listMonitoredIssues(): MonitoredIssueRecord[];
  save(): void;
}

export class FileStateStore implements StateStore {
  private state: MonitorState;

  constructor(private readonly filePath: string) {
    this.state = this.load();
  }

  private load(): MonitorState {
    if (!existsSync(this.filePath)) {
      return { version: 1, prs: {} };
    }
    const raw = readFileSync(this.filePath, "utf8");
    return MonitorStateSchema.parse(JSON.parse(raw));
  }

  private ensurePr(prNumber: number, headSha: string): PrStateRecord {
    const key = String(prNumber);
    const existing = this.state.prs[key];
    if (existing) {
      existing.headSha = headSha;
      existing.lastCheckedAt = new Date().toISOString();
      return existing;
    }
    const created: PrStateRecord = {
      prNumber,
      headSha,
      lastCheckedAt: new Date().toISOString(),
      processedFindingIds: [],
      triageResults: {},
      fixResults: {},
    };
    this.state.prs[key] = created;
    return created;
  }

  getPrState(prNumber: number): PrStateRecord | undefined {
    return this.state.prs[String(prNumber)];
  }

  hasProcessedFinding(prNumber: number, findingId: string): boolean {
    const record = this.getPrState(prNumber);
    return record ? record.processedFindingIds.includes(findingId) : false;
  }

  recordFindingResult(
    prNumber: number,
    headSha: string,
    findingId: string,
    triage: TriageResult,
    fix?: FixDispatchResult,
  ): void {
    const record = this.ensurePr(prNumber, headSha);
    if (!record.processedFindingIds.includes(findingId)) {
      record.processedFindingIds.push(findingId);
    }
    record.triageResults[findingId] = triage;
    if (fix) {
      record.fixResults[findingId] = fix;
    }
  }

  touchPr(prNumber: number, headSha: string): void {
    this.ensurePr(prNumber, headSha);
  }

  trackMonitoredIssue(record: MonitoredIssueRecord): void {
    if (!this.state.monitoredIssues) {
      this.state.monitoredIssues = {};
    }
    this.state.monitoredIssues[record.issueUrl] = record;
  }

  listMonitoredIssues(): MonitoredIssueRecord[] {
    return Object.values(this.state.monitoredIssues ?? {});
  }

  save(): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.filePath);
  }
}
