import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFollowUpActions, executeFollowUpActions } from "../src/triage/actions.js";
import { AppConfig } from "../src/config.js";
import { FoundryAgentClient } from "../src/foundry.js";
import { GitHubIssueSummary, parseIssueRef, PullRequestSummary } from "../src/github.js";
import { formatSummary, PrMonitorOrchestrator } from "../src/orchestrator.js";
import { FixDispatchResultSchema, ReviewFinding, TriageResult } from "../src/schemas.js";
import {
  checkSpecBreakingChangeApproval,
  evaluateSpecBreakingChangeApproval,
  extractSpecReference,
} from "../src/triage/spec-approval.js";
import { FileStateStore } from "../src/state.js";
import { buildProposedToolingIssue, findMatchingSubIssue, resolveToolingSubIssue } from "../src/triage/tooling.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeConfig(stateFile: string, overrides?: Partial<AppConfig>): AppConfig {
  return {
    githubToken: "test-token",
    monitorRepo: "Azure/azure-sdk-for-js",
    monitorIntervalMs: 1000,
    monitorPrLimit: 10,
    monitorPrMaxAgeDays: 7,
    stateFile,
    foundryProjectEndpoint: "https://example.services.ai.azure.com/api/projects/poc",
    foundryApiVersion: "2025-11-15-preview",
    foundryTriageAgentName: "triage",
    foundryFixAgentName: "fix",
    foundryModelDeployment: "gpt-4.1",
    dryRun: false,
    postGithubActions: false,
    enabledFixOwners: new Set(["sdk"]),
    escalationMention: "@MaryGao",
    toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
    toolingIssueLabels: ["Mgmt"],
    codegenEpicIssue: "Azure/typespec-azure#6492",
    codegenIssueLabels: ["emitter:typescript", "external:mgmt"],
    sdkFixWorkflowRepo: "MaryGao/azure-sdk-autofix",
    sdkFixWorkflowFile: "sdk-autofix-draft-pr.yml",
    sdkFixWorkflowRef: "main",
    ...overrides,
  };
}

const EXISTING_SUB_ISSUES: GitHubIssueSummary[] = [
  {
    id: 7175206344,
    number: 41195,
    state: "open",
    title:
      "[Changelog Tool] Evaluate major version bump and Breaking Changes entry for writable-to-readonly property changes",
    body: "Changelog tool missed Breaking Changes entry when writable property became readonly.",
    html_url: "https://github.com/Azure/azure-sdk-for-js/issues/41195",
  },
  {
    id: 7175262510,
    number: 41196,
    state: "open",
    title:
      "[Review Agent] Allow same preview api-version across beta releases (api-version-not-newer false positive)",
    body: "Re-releasing beta.1 to beta.2 on same preview api-version is valid.",
    html_url: "https://github.com/Azure/azure-sdk-for-js/issues/41196",
  },
];

const TOOLING_FINDING: ReviewFinding = {
  findingId: "review_comment:5008137223",
  repo: "Azure/azure-sdk-for-js",
  prNumber: 41189,
  prTitle: "[AutoPR @azure-arm-machinelearning]-generated-from-SDK Generation",
  prUrl: "https://github.com/Azure/azure-sdk-for-js/pull/41189",
  headSha: "d4bc366a39159dfa69b749eded1e470774179533",
  source: "copilot-code-review",
  kind: "review_comment",
  author: "Copilot",
  commentId: 5008137223,
  path: "sdk/machinelearning/arm-machinelearning/src/models/models.ts",
  line: 2799,
  body: "Making `provisioningState` readonly is a source-breaking change, but the 4.1.0 changelog lists only additions without a Breaking Changes entry or major version bump.",
  createdAt: "2026-12-22T01:00:00Z",
  url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#discussion_r5008137223",
};

const TOOLING_TRIAGE: TriageResult = {
  findingId: TOOLING_FINDING.findingId,
  verdict: "confirmed_issue",
  confidence: "high",
  owner: "tooling",
  evidence:
    "Changelog tool released writable-to-readonly breaking change without major version bump or Breaking Changes entry.",
  needsHumanEscalation: false,
};

describe("Tooling sub-issue deduplication and creation (#41193)", () => {
  it("parses short and URL GitHub issue references", () => {
    expect(parseIssueRef("Azure/azure-sdk-for-js#41193")).toEqual({
      repo: "Azure/azure-sdk-for-js",
      issueNumber: 41193,
    });
    expect(parseIssueRef("https://github.com/Azure/azure-sdk-for-js/issues/41193")).toEqual({
      repo: "Azure/azure-sdk-for-js",
      issueNumber: 41193,
    });
  });

  it("distinguishes CCR vs Agentic Workflow in proposed Review Agent issue titles and bodies", () => {
    const ccrIssue = buildProposedToolingIssue(
      { ...TOOLING_FINDING, source: "copilot-code-review" },
      {
        findingId: TOOLING_FINDING.findingId,
        verdict: "false_positive",
        confidence: "high",
        owner: "tooling",
        evidence: "Routine comment on generated *Context.ts credentials.scopes.",
        needsHumanEscalation: false,
      },
      "Azure/azure-sdk-for-js#41193",
    );
    expect(ccrIssue.title).toMatch(/^\[Review Agent - CCR\] /);
    expect(ccrIssue.body).toContain("Copilot Code Review (CCR)");
    expect(ccrIssue.body).toContain(`- **Review Comment:** ${TOOLING_FINDING.url}`);
    expect(ccrIssue.body).not.toContain(`- **PR:** ${TOOLING_FINDING.prUrl}`);

    const agenticIssue = buildProposedToolingIssue(
      { ...TOOLING_FINDING, source: "agentic-workflow" },
      {
        findingId: TOOLING_FINDING.findingId,
        verdict: "false_positive",
        confidence: "high",
        owner: "tooling",
        evidence: "api-version-not-newer flagged beta.1 to beta.2 on same preview api-version.",
        needsHumanEscalation: false,
      },
      "Azure/azure-sdk-for-js#41193",
    );
    expect(agenticIssue.title).toMatch(/^\[Review Agent - Agentic Workflow\] /);
    expect(agenticIssue.body).toContain("Agentic Workflow");
  });

  it("matches an existing sub-issue under #41193, skips duplicate creation, and skips direct Fix Agent dispatch", async () => {
    const match = findMatchingSubIssue(EXISTING_SUB_ISSUES, TOOLING_FINDING, TOOLING_TRIAGE);
    expect(match.matchedIssue?.number).toBe(41195);

    const resolution = await resolveToolingSubIssue(
      TOOLING_FINDING,
      TOOLING_TRIAGE,
      "Azure/azure-sdk-for-js#41193",
      { listSubIssues: vi.fn().mockResolvedValue(EXISTING_SUB_ISSUES) },
    );

    const planned = buildFollowUpActions(
      TOOLING_FINDING,
      TOOLING_TRIAGE,
      {
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        enabledFixOwners: new Set(["sdk", "tooling"]),
      },
      undefined,
      { toolingResolution: resolution },
    );

    // Existing known issue matched: only reply linking existing #41195 (no duplicate issue, no direct Fix Agent dispatch).
    expect(planned.map((a) => a.kind)).toEqual(["reply_pr_comment"]);
    expect(planned[0].matchedIssueUrl).toBe("https://github.com/Azure/azure-sdk-for-js/issues/41195");
    expect(planned[0].commentBody).toContain("https://github.com/Azure/azure-sdk-for-js/issues/41195");

    const writer = {
      createIssue: vi.fn(),
      addSubIssue: vi.fn(),
      replyToReviewComment: vi.fn().mockResolvedValue({
        html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#discussion_r9999",
      }),
      createIssueComment: vi.fn(),
    };

    // Preview mode must not call any GitHub writer.
    const preview = await executeFollowUpActions("Azure/azure-sdk-for-js", 41189, planned, writer, false);
    expect(preview[0].executed).toBe(false);
    expect(writer.createIssue).not.toHaveBeenCalled();
    expect(writer.replyToReviewComment).not.toHaveBeenCalled();

    // Apply mode replies linking existing #41195 without creating a duplicate issue.
    const applied = await executeFollowUpActions("Azure/azure-sdk-for-js", 41189, planned, writer, true);
    expect(writer.createIssue).not.toHaveBeenCalled();
    expect(writer.addSubIssue).not.toHaveBeenCalled();
    expect(writer.replyToReviewComment).toHaveBeenCalledTimes(1);
    expect(applied[0].executed).toBe(true);
    expect(applied[0].postedUrl).toContain("discussion_r9999");
  });

  it("creates and attaches a new sub-issue under #41193 and links it in the PR reply when no match exists", async () => {
    const novelFinding: ReviewFinding = {
      ...TOOLING_FINDING,
      findingId: "review_comment:9001",
      commentId: 9001,
      body: "Package metadata.json emitter omitted the TypeSpec commit digest field.",
    };
    const novelTriage: TriageResult = {
      findingId: novelFinding.findingId,
      verdict: "confirmed_issue",
      confidence: "high",
      owner: "tooling",
      evidence: "Metadata emitter dropped TypeSpec commit digest field.",
      needsHumanEscalation: false,
    };

    const resolution = await resolveToolingSubIssue(
      novelFinding,
      novelTriage,
      "Azure/azure-sdk-for-js#41193",
      { listSubIssues: vi.fn().mockResolvedValue(EXISTING_SUB_ISSUES) },
    );
    expect(resolution.matchedIssue).toBeUndefined();

    const planned = buildFollowUpActions(
      novelFinding,
      novelTriage,
      {
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        enabledFixOwners: new Set(["sdk", "tooling"]),
      },
      undefined,
      { toolingResolution: resolution },
    );

    expect(planned.map((a) => a.kind)).toEqual([
      "create_tooling_subissue",
      "reply_pr_comment",
      "dispatch_fix_agent",
    ]);
    expect(planned[0].issueTitle).toContain("Metadata emitter");
    expect(planned[0].issueBody).toContain("Azure/azure-sdk-for-js#41193");
    expect(planned[1].commentBody).toContain("<new sub-issue under Azure/azure-sdk-for-js#41193>");

    const writer = {
      createIssue: vi.fn().mockResolvedValue({
        id: 888888,
        number: 41250,
        title: planned[0].issueTitle!,
        body: planned[0].issueBody!,
        state: "open",
        html_url: "https://github.com/Azure/azure-sdk-for-js/issues/41250",
      }),
      addSubIssue: vi.fn().mockResolvedValue(undefined),
      replyToReviewComment: vi.fn().mockResolvedValue({
        html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#discussion_r8888",
      }),
      createIssueComment: vi.fn(),
    };

    // Preview mode does nothing.
    await executeFollowUpActions("Azure/azure-sdk-for-js", 41189, planned, writer, false);
    expect(writer.createIssue).not.toHaveBeenCalled();
    expect(writer.addSubIssue).not.toHaveBeenCalled();
    expect(writer.replyToReviewComment).not.toHaveBeenCalled();

    // Apply mode creates issue, attaches under #41193, and substitutes its real URL in the reply.
    const applied = await executeFollowUpActions("Azure/azure-sdk-for-js", 41189, planned, writer, true);
    expect(writer.createIssue).toHaveBeenCalledWith(
      "Azure/azure-sdk-for-js",
      planned[0].issueTitle,
      planned[0].issueBody,
      ["Mgmt"],
    );
    expect(writer.addSubIssue).toHaveBeenCalledWith("Azure/azure-sdk-for-js", 41193, 888888);
    expect(writer.replyToReviewComment).toHaveBeenCalledWith(
      "Azure/azure-sdk-for-js",
      41189,
      9001,
      expect.stringContaining("https://github.com/Azure/azure-sdk-for-js/issues/41250"),
    );
    expect(applied[0].executed).toBe(true);
    expect(applied[0].postedUrl).toBe("https://github.com/Azure/azure-sdk-for-js/issues/41250");
    expect(applied[1].executed).toBe(true);
    expect(applied[1].commentBody).toContain("https://github.com/Azure/azure-sdk-for-js/issues/41250");
  });
});

describe("Spec-level breaking-change approval check (owner: service_team)", () => {
  it("extracts spec references from both direct PR URLs and commit/blob URLs", () => {
    expect(
      extractSpecReference("Spec PR: https://github.com/Azure/azure-rest-api-specs/pull/46659"),
    ).toEqual({ repo: "Azure/azure-rest-api-specs", prNumber: 46659 });

    expect(
      extractSpecReference(
        "| **TypeSpec source** | [`tspconfig.yaml`](https://github.com/Azure/azure-rest-api-specs/blob/ecd4fa98b78511dac587d6f368ec7b1048c8124e/specification/maps/tspconfig.yaml) |",
      ),
    ).toEqual({
      repo: "Azure/azure-rest-api-specs",
      commitSha: "ecd4fa98b78511dac587d6f368ec7b1048c8124e",
    });

    expect(extractSpecReference("No spec link here")).toBeUndefined();
  });

  it("classifies JS-approved spec breaking changes as small_issue even when BreakingChangeReviewRequired remains", async () => {
    const specPr: PullRequestSummary = {
      number: 46659,
      title: "Add Azure Maps 2026-12-01 stable control plane api version.",
      url: "https://github.com/Azure/azure-rest-api-specs/pull/46659",
      headSha: "ecd4fa98b78511dac587d6f368ec7b1048c8124e",
      author: "service-dev",
      labels: [
        "ARMSignedOff",
        "BreakingChangeReviewRequired",
        "BreakingChange-JavaScript-Sdk",
        "BreakingChange-JavaScript-Sdk-Approved",
      ],
      body: "",
    };

    const result = await checkSpecBreakingChangeApproval(
      "Source commit: https://github.com/Azure/azure-rest-api-specs/commit/ecd4fa98b78511dac587d6f368ec7b1048c8124e",
      {
        getPullRequest: vi.fn(),
        listCommitPullRequests: vi.fn().mockResolvedValue([specPr]),
      },
    );

    expect(result.status).toBe("approved");
    expect(result.severity).toBe("small_issue");
    expect(result.specPrUrl).toBe(specPr.url);
    expect(result.matchedLabels).toContain("BreakingChange-JavaScript-Sdk-Approved");

    const actions = buildFollowUpActions(
      TOOLING_FINDING,
      {
        findingId: TOOLING_FINDING.findingId,
        verdict: "confirmed_issue",
        confidence: "high",
        owner: "service_team",
        evidence: "Major version 11.0.0 released <6 months after 10.0.0 with parameter rename.",
        needsHumanEscalation: true,
      },
      {
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        enabledFixOwners: new Set(["sdk", "tooling"]),
      },
      undefined,
      { specApproval: result },
    );

    expect(actions[0].commentBody).toContain("@MaryGao");
    expect(actions[0].commentBody).toContain("Small Issue (Spec-Approved Breaking Change)");
    expect(actions[0].commentBody).toContain(specPr.url);
  });

  it("classifies unapproved spec breaking changes as major_blocker", () => {
    const result = evaluateSpecBreakingChangeApproval(
      {
        number: 47000,
        url: "https://github.com/Azure/azure-rest-api-specs/pull/47000",
        labels: ["ARMSignedOff", "BreakingChangeReviewRequired", "BreakingChange-JavaScript-Sdk"],
      },
      "Azure/azure-rest-api-specs",
    );

    expect(result.status).toBe("unapproved");
    expect(result.severity).toBe("major_blocker");

    const actions = buildFollowUpActions(
      TOOLING_FINDING,
      {
        findingId: TOOLING_FINDING.findingId,
        verdict: "confirmed_issue",
        confidence: "high",
        owner: "service_team",
        evidence: "Unapproved parameter rename in stable GA release.",
        needsHumanEscalation: true,
      },
      {
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        enabledFixOwners: new Set(["sdk", "tooling"]),
      },
      undefined,
      { specApproval: result },
    );

    expect(actions[0].commentBody).toContain("@MaryGao");
    expect(actions[0].commentBody).toContain("Major Blocker (Unapproved Breaking Change)");
    expect(actions[0].commentBody).toContain("https://github.com/Azure/azure-rest-api-specs/pull/47000");
  });
});

describe("SDK draft-PR fix execution and preview vs --apply safety", () => {
  it("builds draft-only SDK workflow dispatch and only dispatches when postGithubActions=true", async () => {
    const sdkFinding: ReviewFinding = {
      ...TOOLING_FINDING,
      findingId: "review_comment:777",
      commentId: 777,
      path: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
      body: "Release date format in CHANGELOG.md is invalid.",
    };
    const sdkTriage: TriageResult = {
      findingId: sdkFinding.findingId,
      verdict: "confirmed_issue",
      confidence: "high",
      owner: "sdk",
      evidence: "Invalid changelog date format",
      fixTarget: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
      validationPlan: "pnpm --filter @azure/arm-containerservice build",
      needsHumanEscalation: false,
    };

    const planned = buildFollowUpActions(
      sdkFinding,
      sdkTriage,
      {
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        enabledFixOwners: new Set(["sdk", "tooling"]),
        sdkFixWorkflowRepo: "MaryGao/azure-sdk-autofix",
        sdkFixWorkflowFile: "sdk-autofix-draft-pr.yml",
        sdkFixWorkflowRef: "main",
      },
      {
        targetRepo: "Azure/azure-sdk-for-js",
        validationCommand: "pnpm --filter @azure/arm-containerservice build && pnpm --filter @azure/arm-containerservice test",
        reason: "Fix changelog date format in maintained SDK metadata",
      },
    );

    expect(planned).toHaveLength(1);
    expect(planned[0].kind).toBe("dispatch_fix_agent");
    expect(planned[0].workflowInputs?.draft_only).toBe("true");
    expect(planned[0].workflowInputs?.auto_approve).toBe("false");
    expect(planned[0].workflowInputs?.auto_merge).toBe("false");

    const writer = {
      replyToReviewComment: vi.fn(),
      createIssueComment: vi.fn(),
      dispatchWorkflow: vi.fn().mockResolvedValue({
        workflowUrl:
          "https://github.com/MaryGao/azure-sdk-autofix/actions/workflows/sdk-autofix-draft-pr.yml",
      }),
    };

    // Preview mode must never dispatch the workflow.
    const preview = await executeFollowUpActions("Azure/azure-sdk-for-js", 41189, planned, writer, false);
    expect(preview[0].executed).toBe(false);
    expect(writer.dispatchWorkflow).not.toHaveBeenCalled();

    // Apply mode dispatches the draft-only workflow.
    const applied = await executeFollowUpActions("Azure/azure-sdk-for-js", 41189, planned, writer, true);
    expect(writer.dispatchWorkflow).toHaveBeenCalledTimes(1);
    expect(writer.dispatchWorkflow).toHaveBeenCalledWith(
      "MaryGao/azure-sdk-autofix",
      "sdk-autofix-draft-pr.yml",
      "main",
      expect.objectContaining({
        target_repo: "Azure/azure-sdk-for-js",
        draft_only: "true",
        auto_approve: "false",
        auto_merge: "false",
      }),
    );
    expect(applied[0].executed).toBe(true);
    expect(applied[0].postedUrl).toContain("sdk-autofix-draft-pr.yml");
  });

  it("orchestrator runs read-only dedup and spec checks in preview mode without any GitHub writes", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "autofix-followup-"));
    tempDirs.push(tmpDir);
    const stateFile = path.join(tmpDir, "state.json");

    const pr: PullRequestSummary = {
      number: 41092,
      title: "[AutoPR @azure-arm-containerinstance]-generated-from-SDK Generation",
      url: "https://github.com/Azure/azure-sdk-for-js/pull/41092",
      headSha: "sha41092",
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "Spec PR: https://github.com/Azure/azure-rest-api-specs/pull/47000",
    };

    const findings: ReviewFinding[] = [
      { ...TOOLING_FINDING, prNumber: 41092, prUrl: pr.url },
      {
        findingId: "review_comment:4865585040",
        repo: "Azure/azure-sdk-for-js",
        prNumber: 41092,
        prTitle: pr.title,
        prUrl: pr.url,
        headSha: pr.headSha,
        source: "agentic-workflow",
        kind: "review_comment",
        author: "github-actions[bot]",
        commentId: 4865585040,
        path: "sdk/containerinstance/arm-containerinstance/CHANGELOG.md",
        line: 9,
        body: "Unapproved breaking change in 11.0.0 (<6 months after 10.0.0).",
        createdAt: "2026-12-09T01:00:00Z",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41092#discussion_r4865585040",
      },
    ];

    const github = {
      listOpenJsAutoPrs: vi.fn().mockResolvedValue([pr]),
      getPullRequest: vi.fn().mockResolvedValue({
        number: 47000,
        title: "ContainerInstance breaking change",
        url: "https://github.com/Azure/azure-rest-api-specs/pull/47000",
        headSha: "specsha",
        author: "service-dev",
        labels: ["BreakingChangeReviewRequired"],
        body: "",
      }),
      getPrContext: vi.fn().mockResolvedValue({ pr, changedFiles: ["CHANGELOG.md"] }),
      collectPrFindings: vi.fn().mockResolvedValue(findings),
      listSubIssues: vi.fn().mockResolvedValue(EXISTING_SUB_ISSUES),
      listCommitPullRequests: vi.fn().mockResolvedValue([]),
      createIssue: vi.fn(),
      addSubIssue: vi.fn(),
      replyToReviewComment: vi.fn(),
      createIssueComment: vi.fn(),
      dispatchWorkflow: vi.fn(),
    };

    const foundry: FoundryAgentClient = {
      setupAgents: vi.fn().mockResolvedValue([]),
      triageFinding: vi.fn().mockImplementation(async (finding: ReviewFinding) => {
        if (finding.findingId === TOOLING_FINDING.findingId) {
          return TOOLING_TRIAGE;
        }
        return {
          findingId: finding.findingId,
          verdict: "confirmed_issue",
          confidence: "high",
          owner: "service_team",
          evidence: "Stable major release <6 months after previous GA with parameter rename.",
          needsHumanEscalation: true,
        };
      }),
      dispatchFix: vi.fn().mockResolvedValue({
        findingId: TOOLING_FINDING.findingId,
        status: "dispatched",
        owner: "tooling",
        reason: "Tooling changelog bug",
      }),
    };

    const orchestrator = new PrMonitorOrchestrator(
      makeConfig(stateFile, { postGithubActions: false, enabledFixOwners: new Set(["sdk", "tooling"]) }),
      github,
      foundry,
      new FileStateStore(stateFile),
    );

    const summary = await orchestrator.processPr(pr);
    const rendered = formatSummary(summary);

    // Read-only lookups ran in preview mode.
    expect(github.listSubIssues).toHaveBeenCalledTimes(1);
    expect(github.getPullRequest).toHaveBeenCalledWith("Azure/azure-rest-api-specs", 47000);

    // Existing known sub-issue #41195 matched -> links existing issue and skips direct Fix Agent dispatch.
    expect(foundry.dispatchFix).not.toHaveBeenCalled();
    expect(summary.fixes[0].canFixDirectly).toBe(false);
    expect(summary.fixes[0].linkedIssueUrl).toBe(
      "https://github.com/Azure/azure-sdk-for-js/issues/41195",
    );

    // Zero GitHub write operations in preview mode.
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(github.addSubIssue).not.toHaveBeenCalled();
    expect(github.replyToReviewComment).not.toHaveBeenCalled();
    expect(github.createIssueComment).not.toHaveBeenCalled();
    expect(github.dispatchWorkflow).not.toHaveBeenCalled();

    // Preview summary shows matched issue #41195 and Major Blocker spec check.
    expect(rendered).toContain("Matched Issue: https://github.com/Azure/azure-sdk-for-js/issues/41195");
    expect(rendered).toContain("[SPEC CHECK] status=unapproved severity=major_blocker");
    expect(rendered).toContain("Major Blocker (Unapproved Breaking Change)");
  });

  it("matches generated-code / sovereign-cloud scope false positives to existing #41197 without opening a duplicate", () => {
    const existingSubIssues: GitHubIssueSummary[] = [
      {
        id: 411970,
        number: 41197,
        title:
          "[Review Agent - CCR] Suppress non-critical comments on generated SDK code (e.g. *Context.ts credentials.scopes)",
        body: "Suppress routine comments on generated SDK source files.",
        state: "open",
        html_url: "https://github.com/Azure/azure-sdk-for-js/issues/41197",
      },
    ];
    const finding: ReviewFinding = {
      ...TOOLING_FINDING,
      findingId: "review_comment:4744624978",
      path: "sdk/guestconfiguration/arm-guestconfiguration/src/api/guestContext.ts",
      body: "Sovereign clouds fail auth because default credentials.scopes points to public ARM.",
    };
    const triage: TriageResult = {
      findingId: finding.findingId,
      verdict: "false_positive",
      confidence: "high",
      owner: "tooling",
      evidence: "Routine comment on generated SDK context code.",
      reviewImprovementCandidate: "Avoid commenting on generated code except major bugs.",
      needsHumanEscalation: false,
    };

    const match = findMatchingSubIssue(existingSubIssues, finding, triage);
    expect(match.matchedIssue?.number).toBe(41197);
  });

  it("falls back to evidence when reviewImprovementCandidate is empty and accepts empty draftPrUrl", () => {
    const proposed = buildProposedToolingIssue(
      TOOLING_FINDING,
      {
        findingId: TOOLING_FINDING.findingId,
        verdict: "confirmed_issue",
        confidence: "high",
        owner: "tooling",
        evidence: "Changelog tool omitted dynamic version entry.",
        reviewImprovementCandidate: "",
        needsHumanEscalation: false,
      },
      "Azure/azure-sdk-for-js#41193",
    );
    expect(proposed.title).toBe("[Tooling] Changelog tool omitted dynamic version entry.");

    const parsed = FixDispatchResultSchema.parse({
      findingId: "review_comment:1",
      status: "dispatched",
      owner: "sdk",
      draftPrUrl: "",
      linkedIssueUrl: "   ",
      reason: "Prepared draft edits",
    });
    expect(parsed.draftPrUrl).toBeUndefined();
    expect(parsed.linkedIssueUrl).toBeUndefined();
  });
});
