import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TableClient, TableEntity } from "@azure/data-tables";
import { DefaultAzureCredential } from "@azure/identity";
import { AppConfig } from "./config.js";
import {
  FixDispatchResult,
  MonitoredIssueRecord,
  MonitorState,
  MonitorStateSchema,
  PrStateRecord,
  PrStateRecordSchema,
  TriageResult,
} from "./schemas.js";

export interface StateStore {
  init?(): Promise<void>;
  getPrState(prNumber: number): Promise<PrStateRecord | undefined>;
  hasProcessedFinding(prNumber: number, findingId: string, headSha?: string): Promise<boolean>;
  recordFindingResult(
    prNumber: number,
    headSha: string,
    findingId: string,
    triage: TriageResult,
    fix?: FixDispatchResult,
  ): Promise<void>;
  touchPr(prNumber: number, headSha: string): Promise<void>;
  trackMonitoredIssue(record: MonitoredIssueRecord): Promise<void>;
  listMonitoredIssues(): Promise<MonitoredIssueRecord[]>;
  save(): Promise<void>;
}

const RETRIAGE_VERDICTS_ON_HEAD_SHA_CHANGE = new Set<TriageResult["verdict"]>([
  "confirmed_issue",
  "undetermined",
]);

/**
 * Determines whether a finding can be skipped based on prior state and current PR headSha.
 * - Unprocessed findings are never skipped.
 * - Same headSha (or no headSha provided): already-processed findings are skipped.
 * - Changed headSha: findings previously triaged as confirmed_issue or undetermined are
 *   re-triaged against the new commit; no_issue and false_positive remain skipped.
 */
export function shouldSkipProcessedFinding(
  record: PrStateRecord | undefined,
  findingId: string,
  headSha?: string,
): boolean {
  if (!record || !record.processedFindingIds.includes(findingId)) {
    return false;
  }
  if (!headSha) {
    return true;
  }
  const processedAtSha = record.findingHeadShas?.[findingId] ?? record.headSha;
  if (processedAtSha === headSha) {
    return true;
  }
  const priorTriage = record.triageResults[findingId];
  if (priorTriage && RETRIAGE_VERDICTS_ON_HEAD_SHA_CHANGE.has(priorTriage.verdict)) {
    return false;
  }
  return true;
}

function createPrRecord(prNumber: number, headSha: string): PrStateRecord {
  return {
    prNumber,
    headSha,
    lastCheckedAt: new Date().toISOString(),
    processedFindingIds: [],
    findingHeadShas: {},
    triageResults: {},
    fixResults: {},
  };
}

function touchPrRecord(record: PrStateRecord, headSha: string): void {
  if (record.headSha !== headSha) {
    for (const id of record.processedFindingIds) {
      if (!record.findingHeadShas[id]) {
        record.findingHeadShas[id] = record.headSha;
      }
    }
  }
  record.headSha = headSha;
  record.lastCheckedAt = new Date().toISOString();
}

function applyFindingResult(
  record: PrStateRecord,
  headSha: string,
  findingId: string,
  triage: TriageResult,
  fix?: FixDispatchResult,
): void {
  touchPrRecord(record, headSha);
  if (!record.processedFindingIds.includes(findingId)) {
    record.processedFindingIds.push(findingId);
  }
  record.findingHeadShas[findingId] = headSha;
  record.triageResults[findingId] = triage;
  if (fix) {
    record.fixResults[findingId] = fix;
  }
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
      touchPrRecord(existing, headSha);
      return existing;
    }
    const created = createPrRecord(prNumber, headSha);
    this.state.prs[key] = created;
    return created;
  }

  async getPrState(prNumber: number): Promise<PrStateRecord | undefined> {
    return this.state.prs[String(prNumber)];
  }

  async hasProcessedFinding(
    prNumber: number,
    findingId: string,
    headSha?: string,
  ): Promise<boolean> {
    const record = this.state.prs[String(prNumber)];
    return shouldSkipProcessedFinding(record, findingId, headSha);
  }

  async recordFindingResult(
    prNumber: number,
    headSha: string,
    findingId: string,
    triage: TriageResult,
    fix?: FixDispatchResult,
  ): Promise<void> {
    const record = this.ensurePr(prNumber, headSha);
    applyFindingResult(record, headSha, findingId, triage, fix);
  }

  async touchPr(prNumber: number, headSha: string): Promise<void> {
    this.ensurePr(prNumber, headSha);
  }

  async trackMonitoredIssue(record: MonitoredIssueRecord): Promise<void> {
    if (!this.state.monitoredIssues) {
      this.state.monitoredIssues = {};
    }
    this.state.monitoredIssues[record.issueUrl] = record;
  }

  async listMonitoredIssues(): Promise<MonitoredIssueRecord[]> {
    return Object.values(this.state.monitoredIssues ?? {});
  }

  async save(): Promise<void> {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.filePath);
  }
}

export interface PrStateTableEntity extends TableEntity {
  partitionKey: string;
  rowKey: string;
  prNumber: number;
  headSha: string;
  lastCheckedAt: string;
  stateJson: string;
}

export interface TableClientLike {
  createTable(): Promise<void>;
  getEntity<T extends object = Record<string, unknown>>(
    partitionKey: string,
    rowKey: string,
  ): Promise<T>;
  upsertEntity(entity: TableEntity<object>, mode?: "Merge" | "Replace"): Promise<unknown>;
}

export function sanitizeTableKey(value: string): string {
  return value.replace(/[/\\#?]/g, "_");
}

function getHttpStatusCode(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "statusCode" in error) {
    const code = (error as { statusCode?: unknown }).statusCode;
    return typeof code === "number" ? code : undefined;
  }
  return undefined;
}

export interface AzureTableStateStoreOptions {
  endpoint?: string;
  tableName: string;
  repo: string;
  client?: TableClientLike;
}

export class AzureTableStateStore implements StateStore {
  private readonly client: TableClientLike;
  private readonly partitionKey: string;
  private readonly cache = new Map<number, PrStateRecord | undefined>();
  private readonly dirtyPrNumbers = new Set<number>();
  private monitoredIssuesCache?: Record<string, MonitoredIssueRecord>;
  private monitoredIssuesDirty = false;
  private initialized = false;

  constructor(options: AzureTableStateStoreOptions) {
    this.partitionKey = sanitizeTableKey(options.repo);
    if (options.client) {
      this.client = options.client;
    } else {
      if (!options.endpoint) {
        throw new Error("AzureTableStateStore requires an endpoint or a preconfigured client.");
      }
      this.client = new TableClient(
        options.endpoint,
        options.tableName,
        new DefaultAzureCredential(),
      );
    }
  }

  private rowKeyFor(prNumber: number): string {
    return `pr-${prNumber}`;
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    try {
      await this.client.createTable();
    } catch (error) {
      if (getHttpStatusCode(error) !== 409) {
        throw error;
      }
    }
    this.initialized = true;
  }

  async getPrState(prNumber: number): Promise<PrStateRecord | undefined> {
    if (this.cache.has(prNumber)) {
      return this.cache.get(prNumber);
    }
    await this.init();
    try {
      const entity = await this.client.getEntity<PrStateTableEntity>(
        this.partitionKey,
        this.rowKeyFor(prNumber),
      );
      const parsed = PrStateRecordSchema.parse(JSON.parse(entity.stateJson));
      this.cache.set(prNumber, parsed);
      return parsed;
    } catch (error) {
      if (getHttpStatusCode(error) === 404) {
        this.cache.set(prNumber, undefined);
        return undefined;
      }
      throw error;
    }
  }

  async hasProcessedFinding(
    prNumber: number,
    findingId: string,
    headSha?: string,
  ): Promise<boolean> {
    const record = await this.getPrState(prNumber);
    return shouldSkipProcessedFinding(record, findingId, headSha);
  }

  private async ensurePr(prNumber: number, headSha: string): Promise<PrStateRecord> {
    const existing = await this.getPrState(prNumber);
    if (existing) {
      touchPrRecord(existing, headSha);
      this.dirtyPrNumbers.add(prNumber);
      return existing;
    }
    const created = createPrRecord(prNumber, headSha);
    this.cache.set(prNumber, created);
    this.dirtyPrNumbers.add(prNumber);
    return created;
  }

  async recordFindingResult(
    prNumber: number,
    headSha: string,
    findingId: string,
    triage: TriageResult,
    fix?: FixDispatchResult,
  ): Promise<void> {
    const record = await this.ensurePr(prNumber, headSha);
    applyFindingResult(record, headSha, findingId, triage, fix);
    this.dirtyPrNumbers.add(prNumber);
  }

  async touchPr(prNumber: number, headSha: string): Promise<void> {
    await this.ensurePr(prNumber, headSha);
  }

  private async loadMonitoredIssues(): Promise<Record<string, MonitoredIssueRecord>> {
    if (this.monitoredIssuesCache) {
      return this.monitoredIssuesCache;
    }
    await this.init();
    try {
      const entity = await this.client.getEntity<{ stateJson: string }>(
        this.partitionKey,
        "monitored-issues",
      );
      this.monitoredIssuesCache = JSON.parse(entity.stateJson) as Record<
        string,
        MonitoredIssueRecord
      >;
    } catch (error) {
      if (getHttpStatusCode(error) === 404) {
        this.monitoredIssuesCache = {};
      } else {
        throw error;
      }
    }
    return this.monitoredIssuesCache;
  }

  async trackMonitoredIssue(record: MonitoredIssueRecord): Promise<void> {
    const map = await this.loadMonitoredIssues();
    map[record.issueUrl] = record;
    this.monitoredIssuesDirty = true;
  }

  async listMonitoredIssues(): Promise<MonitoredIssueRecord[]> {
    const map = await this.loadMonitoredIssues();
    return Object.values(map);
  }

  async save(): Promise<void> {
    await this.init();
    for (const prNumber of [...this.dirtyPrNumbers]) {
      const record = this.cache.get(prNumber);
      if (!record) {
        this.dirtyPrNumbers.delete(prNumber);
        continue;
      }
      const entity: PrStateTableEntity = {
        partitionKey: this.partitionKey,
        rowKey: this.rowKeyFor(prNumber),
        prNumber: record.prNumber,
        headSha: record.headSha,
        lastCheckedAt: record.lastCheckedAt,
        stateJson: JSON.stringify(record),
      };
      await this.client.upsertEntity(entity, "Replace");
      this.dirtyPrNumbers.delete(prNumber);
    }
    if (this.monitoredIssuesDirty && this.monitoredIssuesCache) {
      const entity: TableEntity<{ stateJson: string }> = {
        partitionKey: this.partitionKey,
        rowKey: "monitored-issues",
        stateJson: JSON.stringify(this.monitoredIssuesCache),
      };
      await this.client.upsertEntity(entity, "Replace");
      this.monitoredIssuesDirty = false;
    }
  }
}

export function createStateStore(
  config: Pick<
    AppConfig,
    "stateStore" | "stateFile" | "azureStorageTableEndpoint" | "azureStorageTableName" | "monitorRepo"
  >,
): StateStore {
  if (config.stateStore === "azure-table") {
    return new AzureTableStateStore({
      endpoint: config.azureStorageTableEndpoint,
      tableName: config.azureStorageTableName,
      repo: config.monitorRepo,
    });
  }
  return new FileStateStore(config.stateFile);
}
