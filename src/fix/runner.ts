import { AppConfig } from "../config.js";
import { GitHubClient, PullRequestContext } from "../github.js";
import {
  FixDispatchResult,
  PlannedAction,
  PlannedActionSchema,
  ReviewFinding,
  TriageResult,
} from "../schemas.js";

export type FixContextReader = Partial<Pick<GitHubClient, "getFileContent">>;

export type FixWorkflowConfig = Partial<
  Pick<
    AppConfig,
    "monitorRepo" | "sdkFixWorkflowRepo" | "sdkFixWorkflowFile" | "sdkFixWorkflowRef"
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

export function buildSdkFixWorkflowAction(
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
  const workflowRepo = config.sdkFixWorkflowRepo ?? targetRepo;
  const workflowFile = config.sdkFixWorkflowFile ?? "sdk-autofix-draft-pr.yml";
  const workflowRef = config.sdkFixWorkflowRef ?? "main";
  const validationCommand =
    fixResult?.validationCommand ??
    triage.validationPlan ??
    "npm run build && npm test";
  const fixTarget = triage.fixTarget ?? finding.path ?? "";
  const fixSummary =
    fixResult?.rootCauseAnalysis ?? fixResult?.reason ?? triage.evidence;

  const inputs: Record<string, string> = {
    target_repo: targetRepo,
    source_pr_number: String(finding.prNumber),
    source_head_sha: finding.headSha,
    finding_id: finding.findingId,
    fix_target: fixTarget,
    validation_command: validationCommand,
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
      : "";

  return PlannedActionSchema.parse({
    kind: "dispatch_fix_agent",
    executed: false,
    targetUrl: finding.url,
    workflowRepo,
    workflowFile,
    workflowRef,
    workflowInputs: inputs,
    summary: `Dispatch draft-PR SDK fix workflow (${workflowRepo}/${workflowFile}@${workflowRef}) for ${fixTarget || "confirmed sdk defect"}${editNote} [draft-only, no auto-approve/merge].`,
  });
}
