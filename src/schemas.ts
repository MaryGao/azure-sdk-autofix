import { z } from "zod";

export const FindingSourceSchema = z.enum([
  "copilot-code-review",
  "agentic-workflow",
  "human",
  "other",
]);

export const FindingKindSchema = z.enum([
  "review",
  "review_comment",
  "issue_comment",
]);

export const ReviewFindingSchema = z.object({
  findingId: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  prTitle: z.string(),
  prUrl: z.string().url(),
  headSha: z.string().min(1),
  source: FindingSourceSchema,
  kind: FindingKindSchema,
  author: z.string().min(1),
  commentId: z.number().int().positive(),
  reviewId: z.number().int().positive().optional(),
  path: z.string().optional(),
  line: z.number().int().positive().optional(),
  body: z.string().min(1),
  createdAt: z.string().min(1),
  url: z.string().url(),
});

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const TriageVerdictSchema = z.enum([
  "confirmed_issue",
  "false_positive",
  "no_issue",
  "undetermined",
]);

export const DefectOwnerSchema = z.enum([
  "spec",
  "codegen",
  "sdk",
  "tooling",
  "service_team",
  "none",
  "unknown",
]);

const optionalStringSchema = z.preprocess(
  (value) => (value === null || (typeof value === "string" && value.trim() === "") ? undefined : value),
  z.string().optional(),
);

export const TriageResultSchema = z.object({
  findingId: z.string().min(1),
  verdict: TriageVerdictSchema,
  confidence: z.enum(["high", "medium", "low"]),
  owner: DefectOwnerSchema,
  targetRepo: optionalStringSchema,
  evidence: z.string().min(1),
  fixTarget: optionalStringSchema,
  validationPlan: optionalStringSchema,
  needsHumanEscalation: z.boolean(),
  escalationReason: optionalStringSchema,
  reviewImprovementCandidate: optionalStringSchema,
});

export type TriageResult = z.infer<typeof TriageResultSchema>;
export type DefectOwner = z.infer<typeof DefectOwnerSchema>;

export const FixDispatchStatusSchema = z.enum([
  "dispatched",
  "skipped",
  "escalated",
  "dry_run",
  "awaiting_conclusion",
]);

export const PlannedActionKindSchema = z.enum([
  "none",
  "reply_pr_comment",
  "comment_pr",
  "create_tooling_subissue",
  "create_codegen_subissue",
  "dispatch_fix_agent",
]);

export const SpecApprovalStatusSchema = z.enum([
  "approved",
  "unapproved",
  "unknown",
]);

export const BreakingChangeSeveritySchema = z.enum([
  "small_issue",
  "major_blocker",
  "unknown",
]);

export const SpecBreakingChangeCheckSchema = z.object({
  status: SpecApprovalStatusSchema,
  severity: BreakingChangeSeveritySchema,
  specRepo: z.string().optional(),
  specPrNumber: z.number().int().positive().optional(),
  specPrUrl: z.string().url().optional(),
  specCommitSha: z.string().optional(),
  matchedLabels: z.array(z.string()),
  summary: z.string().min(1),
});

export type SpecBreakingChangeCheck = z.infer<typeof SpecBreakingChangeCheckSchema>;

export const PlannedActionSchema = z.object({
  kind: PlannedActionKindSchema,
  executed: z.boolean(),
  targetUrl: z.string().url().optional(),
  replyToCommentId: z.number().int().positive().optional(),
  commentBody: z.string().optional(),
  issueTitle: z.string().optional(),
  issueBody: z.string().optional(),
  issueLabels: z.array(z.string()).optional(),
  matchedIssueUrl: z.string().url().optional(),
  parentEpic: z.string().optional(),
  workflowRepo: z.string().optional(),
  workflowFile: z.string().optional(),
  workflowRef: z.string().optional(),
  workflowInputs: z.record(z.string(), z.string()).optional(),
  postedUrl: z.string().url().optional(),
  summary: z.string().min(1),
});

export type PlannedAction = z.infer<typeof PlannedActionSchema>;

export const CodeEditSchema = z.object({
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  description: z.string().min(1),
});

export type CodeEdit = z.infer<typeof CodeEditSchema>;

const optionalUrlSchema = z.preprocess(
  (value) => (value === null || (typeof value === "string" && value.trim() === "") ? undefined : value),
  z.string().url().optional(),
);

export const FixDispatchResultSchema = z.object({
  findingId: z.string().min(1),
  status: FixDispatchStatusSchema,
  owner: DefectOwnerSchema,
  targetRepo: optionalStringSchema,
  canFixDirectly: z.boolean().optional(),
  rootCauseAnalysis: optionalStringSchema,
  edits: z.array(CodeEditSchema).optional(),
  prTitle: optionalStringSchema,
  prBody: optionalStringSchema,
  draftPrUrl: optionalUrlSchema,
  linkedIssueUrl: optionalUrlSchema,
  prReplyComment: optionalStringSchema,
  validationCommand: optionalStringSchema,
  specApproval: SpecBreakingChangeCheckSchema.optional(),
  actions: z.array(PlannedActionSchema).optional(),
  reason: z.string().min(1),
});

export type FixDispatchResult = z.infer<typeof FixDispatchResultSchema>;

export const FindingLifecycleStatusSchema = z.enum([
  "new",
  "triaged",
  "awaiting_conclusion",
  "ready_to_fix",
  "fixing",
  "draft_pr_open",
  "resolved",
  "escalated",
  "skipped",
]);

export type FindingLifecycleStatus = z.infer<typeof FindingLifecycleStatusSchema>;

export const PrStateRecordSchema = z.object({
  prNumber: z.number().int().positive(),
  headSha: z.string(),
  lastCheckedAt: z.string(),
  processedFindingIds: z.array(z.string()),
  findingHeadShas: z.record(z.string(), z.string()).default({}),
  findingStatuses: z.record(z.string(), FindingLifecycleStatusSchema).default({}),
  triageResults: z.record(z.string(), TriageResultSchema),
  fixResults: z.record(z.string(), FixDispatchResultSchema),
});

export type PrStateRecord = z.infer<typeof PrStateRecordSchema>;

export const MonitoredIssueRecordSchema = z.object({
  issueUrl: z.string().url(),
  repo: z.string().min(1),
  issueNumber: z.number().int().positive(),
  owner: DefectOwnerSchema,
  sourcePrNumber: z.number().int().positive(),
  findingId: z.string().min(1),
  reason: z.string().min(1),
  lastCheckedAt: z.string(),
  lastCommentCount: z.number().int().nonnegative(),
  issueState: z.enum(["open", "closed"]),
  hasNewConclusion: z.boolean(),
});

export type MonitoredIssueRecord = z.infer<typeof MonitoredIssueRecordSchema>;

export const MonitorStateSchema = z.object({
  version: z.literal(1),
  prs: z.record(z.string(), PrStateRecordSchema),
  monitoredIssues: z.record(z.string(), MonitoredIssueRecordSchema).optional(),
});

export type MonitorState = z.infer<typeof MonitorStateSchema>;
