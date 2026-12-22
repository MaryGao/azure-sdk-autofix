import { AppConfig } from "../config.js";
import { GitHubClient, PullRequestContext } from "../github.js";
import { inferLanguageFromRepo } from "../languages.js";
import {
  FixDispatchResult,
  PlannedAction,
  PlannedActionSchema,
  ReviewFinding,
  TriageResult,
} from "../schemas.js";
import { resolveValidationPreset } from "./validation.js";

export type FixContextReader = Partial<Pick<GitHubClient, "getFileContent">>;

export type FixWorkflowConfig = Partial<
  Pick<
    AppConfig,
    | "sdkLanguage"
    | "monitorRepo"
    | "fixMode"
    | "sdkFixWorkflowRepo"
    | "sdkFixWorkflowFile"
    | "sdkFixWorkflowRef"
    | "toolingFixWorkflowRepo"
    | "codegenFixWorkflowRepo"
    | "specFixWorkflowRepo"
  >
>;

export async function prepareFixContext(
  finding: ReviewFinding,
  triage: TriageResult,
  context: PullRequestContext,
  github: FixContextReader,
): Promise<PullRequestContext> {
  const targetFilePath = triage.fixTarget ?? finding.path;
  if (!targetFilePath || !github.getFileContent) {
    return context;
  }

  const targetRepo = triage.targetRepo ?? finding.repo;
  const targetRef = targetRepo === finding.repo ? finding.headSha : "main";
  const targetFileContent = await github.getFileContent(targetRepo, targetFilePath, targetRef);

  return {
    ...context,
    targetFilePath,
    ...(targetFileContent !== undefined ? { targetFileContent } : {}),
  };
}

export function buildOwnerFixWorkflowAction(
  finding: ReviewFinding,
  triage: TriageResult,
  config: FixWorkflowConfig,
  fixResult?: Pick<
    FixDispatchResult,
    | "targetRepo"
    | "rootCauseAnalysis"
    | "edits"
    | "prTitle"
    | "validationCommand"
    | "reason"
  >,
): PlannedAction {
  const targetRepo =
    fixResult?.targetRepo ?? triage.targetRepo ?? config.monitorRepo ?? finding.repo;
  const ownerWorkflowRepoMap: Partial<Record<TriageResult["owner"], string | undefined>> = {
    sdk: config.sdkFixWorkflowRepo,
    tooling: config.toolingFixWorkflowRepo ?? config.sdkFixWorkflowRepo,
    codegen: config.codegenFixWorkflowRepo,
    spec: config.specFixWorkflowRepo,
  };
  const workflowRepo = ownerWorkflowRepoMap[triage.owner] ?? targetRepo;
  const workflowFile = config.sdkFixWorkflowFile ?? "sdk-autofix-draft-pr.yml";
  const workflowRef = config.sdkFixWorkflowRef ?? "main";
  const validationPreset = resolveValidationPreset(
    fixResult?.validationCommand ?? triage.validationPlan,
  );
  const fixTarget = triage.fixTarget ?? finding.path ?? "";
  const fixSummary =
    fixResult?.rootCauseAnalysis ?? fixResult?.reason ?? triage.evidence;
  const language = config.sdkLanguage ?? inferLanguageFromRepo(targetRepo);
  const hasEdits = Boolean(fixResult?.edits && fixResult.edits.length > 0);
  const fixMode = config.fixMode ?? (hasEdits ? "patch" : "iterative");

  const inputs: Record<string, string> = {
    target_repo: targetRepo,
    sdk_language: language,
    fix_mode: fixMode,
    source_pr_number: String(finding.prNumber),
    source_head_sha: finding.headSha,
    finding_id: finding.findingId,
    fix_target: fixTarget,
    validation_preset: validationPreset,
    validation_command: validationPreset,
    fix_summary: fixSummary,
    draft_only: "true",
    auto_approve: "false",
    auto_merge: "false",
  };

  if (fixResult?.edits && fixResult.edits.length > 0) {
    const serialized = JSON.stringify(fixResult.edits);
    // Keep within GitHub workflow_dispatch input size limits.
    if (serialized.length <= 60_000) {
      inputs.edits_json = serialized;
    }
  }

  const editNote =
    fixResult?.edits && fixResult.edits.length > 0
      ? `, ${fixResult.edits.length} edit(s)`
      : `, mode=${fixMode}`;

  return PlannedActionSchema.parse({
    kind: "dispatch_fix_agent",
    executed: false,
    targetUrl: finding.url,
    workflowRepo,
    workflowFile,
    workflowRef,
    workflowInputs: inputs,
    summary: `Dispatch draft-PR ${triage.owner.toUpperCase()} fix workflow (${workflowRepo}/${workflowFile}@${workflowRef}) for ${fixTarget || `confirmed ${triage.owner} defect`}${editNote} [draft-only, no auto-approve/merge].`,
  });
}

export const buildSdkFixWorkflowAction = buildOwnerFixWorkflowAction;
