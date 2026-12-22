import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getLanguageProfile, SdkLanguage } from "./languages.js";
import { DefectOwner, DefectOwnerSchema } from "./schemas.js";

export type StateStoreType = "file" | "azure-table";
export type FixExecutionMode = "patch" | "iterative";

export interface AppConfig {
  githubToken: string;
  sdkLanguage: SdkLanguage;
  monitorRepo: string;
  monitorIntervalMs: number;
  monitorPrLimit: number;
  monitorPrMaxAgeDays: number;
  stateStore: StateStoreType;
  stateFile: string;
  azureStorageTableEndpoint?: string;
  azureStorageTableName: string;
  foundryProjectEndpoint: string;
  foundryApiVersion: string;
  foundryTriageAgentName: string;
  foundryFixAgentName: string;
  foundryModelDeployment: string;
  foundryTriageModelDeployment: string;
  foundryFixModelDeployment: string;
  foundryApiKey?: string;
  dryRun: boolean;
  postGithubActions: boolean;
  enableDeterministicTriageRules?: boolean;
  fixMode?: FixExecutionMode;
  enabledFixOwners: Set<DefectOwner>;
  escalationMention: string;
  toolingEpicIssue: string;
  toolingIssueLabels: string[];
  codegenEpicIssue: string;
  codegenIssueLabels: string[];
  sdkFixWorkflowRepo?: string;
  sdkFixWorkflowFile: string;
  sdkFixWorkflowRef: string;
  toolingFixWorkflowRepo?: string;
  codegenFixWorkflowRepo?: string;
  specFixWorkflowRepo?: string;
}

function loadDotEnv(cwd: string): void {
  const envPath = path.join(cwd, ".env");
  if (!existsSync(envPath)) {
    return;
  }
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1).trim();
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function resolveGithubToken(): string {
  if (process.env.GITHUB_TOKEN?.trim()) {
    return process.env.GITHUB_TOKEN.trim();
  }
  try {
    const token = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (token) {
      return token;
    }
  } catch {
    // Fall through to error below.
  }
  throw new Error(
    "Missing GITHUB_TOKEN environment variable and could not read token from `gh auth token`.",
  );
}

const FIXABLE_OWNERS = new Set<DefectOwner>(["spec", "codegen", "sdk", "tooling"]);

function parseEnabledOwners(raw: string | undefined): Set<DefectOwner> {
  const value = raw ?? "sdk";
  const owners = new Set<DefectOwner>();
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const parsed = DefectOwnerSchema.safeParse(trimmed);
    if (!parsed.success || !FIXABLE_OWNERS.has(parsed.data)) {
      throw new Error(
        `Invalid ENABLED_FIX_OWNERS entry: "${trimmed}". Fix Agent accepts: spec, codegen, sdk, tooling.`,
      );
    }
    owners.add(parsed.data);
  }
  return owners;
}

function parseLabelList(raw: string | undefined, fallback: string[]): string[] {
  if (!raw?.trim()) {
    return fallback;
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadConfig(cwd = process.cwd()): AppConfig {
  loadDotEnv(cwd);

  const dryRun = (process.env.DRY_RUN ?? "true").toLowerCase() === "true";
  const postGithubActions =
    (process.env.POST_GITHUB_ACTIONS ?? "false").toLowerCase() === "true";
  const foundryProjectEndpoint = (process.env.FOUNDRY_PROJECT_ENDPOINT ?? "").trim();
  if (!dryRun && !foundryProjectEndpoint) {
    throw new Error(
      "FOUNDRY_PROJECT_ENDPOINT is required when DRY_RUN=false.",
    );
  }

  const foundryModelDeployment = (process.env.FOUNDRY_MODEL_DEPLOYMENT ?? "gpt-4.1").trim();
  const foundryTriageModelDeployment = (
    process.env.FOUNDRY_TRIAGE_MODEL_DEPLOYMENT?.trim() || foundryModelDeployment
  );
  const foundryFixModelDeployment = (
    process.env.FOUNDRY_FIX_MODEL_DEPLOYMENT?.trim() || foundryModelDeployment
  );

  const rawStateStore = (process.env.STATE_STORE ?? "file").trim().toLowerCase();
  if (rawStateStore !== "file" && rawStateStore !== "azure-table") {
    throw new Error(`Invalid STATE_STORE value "${rawStateStore}". Expected "file" or "azure-table".`);
  }
  const stateStore: StateStoreType = rawStateStore;
  const azureStorageTableEndpoint =
    process.env.AZURE_STORAGE_TABLE_ENDPOINT?.trim() || undefined;
  if (stateStore === "azure-table" && !azureStorageTableEndpoint) {
    throw new Error(
      "AZURE_STORAGE_TABLE_ENDPOINT is required when STATE_STORE=azure-table.",
    );
  }

  const rawLanguage = process.env.SDK_LANGUAGE?.trim();
  const explicitRepo = process.env.MONITOR_REPO?.trim();
  const profile = getLanguageProfile(rawLanguage || explicitRepo || "js");
  const monitorRepo = explicitRepo || profile.defaultMonitorRepo;
  const rawFixMode = (process.env.FIX_MODE ?? "patch").trim().toLowerCase();
  const fixMode: FixExecutionMode = rawFixMode === "iterative" ? "iterative" : "patch";
  const enableDeterministicTriageRules =
    (process.env.ENABLE_DETERMINISTIC_TRIAGE_RULES ?? "true").toLowerCase() !== "false";

  return {
    githubToken: resolveGithubToken(),
    sdkLanguage: profile.language,
    monitorRepo,
    monitorIntervalMs: Number(process.env.MONITOR_INTERVAL_MS ?? "60000"),
    monitorPrLimit: Number(process.env.MONITOR_PR_LIMIT ?? "20"),
    monitorPrMaxAgeDays: Number(process.env.MONITOR_PR_MAX_AGE_DAYS ?? "7"),
    stateStore,
    stateFile: path.resolve(cwd, process.env.STATE_FILE ?? ".state/monitor-state.json"),
    azureStorageTableEndpoint,
    azureStorageTableName: (process.env.AZURE_STORAGE_TABLE_NAME ?? "prmonitorstate").trim(),
    foundryProjectEndpoint,
    foundryApiVersion: (process.env.FOUNDRY_API_VERSION ?? "2025-11-15-preview").trim(),
    foundryTriageAgentName: (process.env.FOUNDRY_TRIAGE_AGENT_NAME ?? "azure-sdk-autofix-triage").trim(),
    foundryFixAgentName: (process.env.FOUNDRY_FIX_AGENT_NAME ?? "azure-sdk-autofix-fixer").trim(),
    foundryModelDeployment,
    foundryTriageModelDeployment,
    foundryFixModelDeployment,
    foundryApiKey: process.env.FOUNDRY_API_KEY?.trim() || undefined,
    dryRun,
    postGithubActions,
    enableDeterministicTriageRules,
    fixMode,
    enabledFixOwners: parseEnabledOwners(process.env.ENABLED_FIX_OWNERS ?? "sdk,tooling"),
    escalationMention: (process.env.ESCALATION_MENTION ?? "@MaryGao").trim(),
    toolingEpicIssue: (process.env.TOOLING_EPIC_ISSUE ?? "Azure/azure-sdk-for-js#41193").trim(),
    toolingIssueLabels: parseLabelList(
      process.env.TOOLING_ISSUE_LABELS,
      profile.defaultToolingLabels,
    ),
    codegenEpicIssue: (process.env.CODEGEN_EPIC_ISSUE ?? "Azure/typespec-azure#6492").trim(),
    codegenIssueLabels: parseLabelList(
      process.env.CODEGEN_ISSUE_LABELS,
      profile.defaultCodegenLabels,
    ),
    sdkFixWorkflowRepo: process.env.SDK_FIX_WORKFLOW_REPO?.trim() || undefined,
    sdkFixWorkflowFile: (process.env.SDK_FIX_WORKFLOW_FILE ?? "sdk-autofix-draft-pr.yml").trim(),
    sdkFixWorkflowRef: (process.env.SDK_FIX_WORKFLOW_REF ?? "main").trim(),
    toolingFixWorkflowRepo: process.env.TOOLING_FIX_WORKFLOW_REPO?.trim() || undefined,
    codegenFixWorkflowRepo: process.env.CODEGEN_FIX_WORKFLOW_REPO?.trim() || undefined,
    specFixWorkflowRepo: process.env.SPEC_FIX_WORKFLOW_REPO?.trim() || undefined,
  };
}
