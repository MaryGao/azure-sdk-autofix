import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppConfig } from "../src/config.js";
import { checkMonitoredIssues } from "../src/fix/monitor.js";
import { applyCodeEdits, resolveSafeRepoPath } from "../src/fix/patcher.js";
import { buildSdkFixWorkflowAction, prepareFixContext } from "../src/fix/runner.js";
import { FoundryAgentClient } from "../src/foundry.js";
import { PullRequestSummary } from "../src/github.js";
import { formatSummary, PrMonitorOrchestrator } from "../src/orchestrator.js";
import { CodeEdit, ReviewFinding, TriageResult } from "../src/schemas.js";
import { FileStateStore } from "../src/state.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "autofix-patcher-"));
  tempDirs.push(dir);
  return dir;
}

describe("Fix Agent atomic code patcher (src/fix/patcher.ts)", () => {
  it("validates edits in dry-run without modifying disk, then applies cleanly", () => {
    const repoRoot = createTempRepo();
    const changelogRel = "sdk/containerservice/arm-containerservice/CHANGELOG.md";
    const changelogAbs = path.join(repoRoot, changelogRel);
    mkdirSync(path.dirname(changelogAbs), { recursive: true });
    const original = "# Release History\n\n## 25.9.0 (2026-13-45)\n\n### Features Added\n";
    writeFileSync(changelogAbs, original, "utf8");

    const edits: CodeEdit[] = [
      {
        path: changelogRel,
        oldText: "## 25.9.0 (2026-13-45)",
        newText: "## 25.9.0 (2026-12-22)",
        description: "Fix invalid release date format in CHANGELOG.md",
      },
    ];

    const dryResult = applyCodeEdits(repoRoot, edits, { dryRun: true });
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.appliedFiles).toEqual([changelogRel]);
    expect(readFileSync(changelogAbs, "utf8")).toBe(original);

    const liveResult = applyCodeEdits(repoRoot, edits, { dryRun: false });
    expect(liveResult.dryRun).toBe(false);
    expect(readFileSync(changelogAbs, "utf8")).toContain("## 25.9.0 (2026-12-22)");
  });

  it("is atomic: writes nothing when a later edit fails to match", () => {
    const repoRoot = createTempRepo();
    const fileA = path.join(repoRoot, "a.ts");
    const fileB = path.join(repoRoot, "b.ts");
    writeFileSync(fileA, "export const a = 1;\n", "utf8");
    writeFileSync(fileB, "export const b = 2;\n", "utf8");

    expect(() =>
      applyCodeEdits(repoRoot, [
        { path: "a.ts", oldText: "a = 1", newText: "a = 10", description: "update a" },
        { path: "b.ts", oldText: "nonexistent", newText: "b = 20", description: "bad edit" },
      ]),
    ).toThrow(/oldText was not found/);

    // First file must remain untouched.
    expect(readFileSync(fileA, "utf8")).toBe("export const a = 1;\n");
  });

  it("rejects path traversal, absolute paths, and ambiguous multi-match edits", () => {
    const repoRoot = createTempRepo();
    const dupFile = path.join(repoRoot, "dup.ts");
    writeFileSync(dupFile, "const x = 1;\nconst x = 1;\n", "utf8");

    expect(() => resolveSafeRepoPath(repoRoot, "../outside.txt")).toThrow(/escapes repository root/);
    expect(() => resolveSafeRepoPath(repoRoot, path.resolve(repoRoot, "dup.ts"))).toThrow(
      /must be a relative path/,
    );
    expect(() =>
      applyCodeEdits(repoRoot, [
        { path: "dup.ts", oldText: "const x = 1;", newText: "const x = 2;", description: "dup" },
      ]),
    ).toThrow(/matched 2 times/);
  });
});

describe("Fix Agent context preparation and workflow execution (src/fix/runner.ts)", () => {
  const sdkFinding: ReviewFinding = {
    findingId: "review_comment:8001",
    repo: "Azure/azure-sdk-for-js",
    prNumber: 41191,
    prTitle: "[AutoPR @azure-arm-containerservice]-generated-from-SDK Generation",
    prUrl: "https://github.com/Azure/azure-sdk-for-js/pull/41191",
    headSha: "sha41191",
    source: "copilot-code-review",
    kind: "review_comment",
    author: "Copilot",
    commentId: 8001,
    path: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
    line: 3,
    body: "Release date format in CHANGELOG.md is invalid.",
    createdAt: "2026-12-22T01:00:00Z",
    url: "https://github.com/Azure/azure-sdk-for-js/pull/41191#discussion_r8001",
  };

  const sdkTriage: TriageResult = {
    findingId: sdkFinding.findingId,
    verdict: "confirmed_issue",
    confidence: "high",
    owner: "sdk",
    targetRepo: "Azure/azure-sdk-for-js",
    evidence: "Malformed date in CHANGELOG.md header.",
    fixTarget: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
    validationPlan: "pnpm --filter @azure/arm-containerservice build",
    needsHumanEscalation: false,
  };

  it("fetches target file content at headSha for Fix Agent analysis", async () => {
    const pr: PullRequestSummary = {
      number: 41191,
      title: sdkFinding.prTitle,
      url: sdkFinding.prUrl,
      headSha: sdkFinding.headSha,
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    };

    const getFileContent = vi
      .fn()
      .mockResolvedValue("# Release History\n\n## 25.9.0 (2026-13-45)\n");

    const enriched = await prepareFixContext(
      sdkFinding,
      sdkTriage,
      { pr, changedFiles: [sdkFinding.path!] },
      { getFileContent },
    );

    expect(getFileContent).toHaveBeenCalledWith(
      "Azure/azure-sdk-for-js",
      "sdk/containerservice/arm-containerservice/CHANGELOG.md",
      "sha41191",
    );
    expect(enriched.targetFilePath).toBe("sdk/containerservice/arm-containerservice/CHANGELOG.md");
    expect(enriched.targetFileContent).toContain("2026-13-45");
  });

  it("orchestrates Triage -> target file fetch -> Fix Agent edits -> draft-only workflow dispatch", async () => {
    const tmpDir = createTempRepo();
    const stateFile = path.join(tmpDir, "state.json");
    const pr: PullRequestSummary = {
      number: 41191,
      title: sdkFinding.prTitle,
      url: sdkFinding.prUrl,
      headSha: sdkFinding.headSha,
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    };

    const edits: CodeEdit[] = [
      {
        path: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
        oldText: "## 25.9.0 (2026-13-45)",
        newText: "## 25.9.0 (2026-12-22)",
        description: "Correct invalid release date",
      },
    ];

    const github = {
      listOpenJsAutoPrs: vi.fn().mockResolvedValue([pr]),
      getPullRequest: vi.fn().mockResolvedValue(pr),
      getPrContext: vi.fn().mockResolvedValue({ pr, changedFiles: [sdkFinding.path!] }),
      collectPrFindings: vi.fn().mockResolvedValue([sdkFinding]),
      getFileContent: vi.fn().mockResolvedValue("# Release History\n\n## 25.9.0 (2026-13-45)\n"),
      replyToReviewComment: vi.fn(),
      createIssueComment: vi.fn(),
      dispatchWorkflow: vi.fn().mockResolvedValue({
        workflowUrl:
          "https://github.com/MaryGao/azure-sdk-autofix/actions/workflows/sdk-autofix-draft-pr.yml",
      }),
    };

    const foundry: FoundryAgentClient = {
      setupAgents: vi.fn().mockResolvedValue([]),
      triageFinding: vi.fn().mockResolvedValue(sdkTriage),
      dispatchFix: vi.fn().mockResolvedValue({
        findingId: sdkFinding.findingId,
        status: "dispatched",
        owner: "sdk",
        targetRepo: "Azure/azure-sdk-for-js",
        rootCauseAnalysis: "CHANGELOG.md header uses invalid month/day 2026-13-45.",
        edits,
        prTitle: "Fix CHANGELOG.md release date for @azure/arm-containerservice",
        validationCommand: "pnpm --filter @azure/arm-containerservice build",
        reason: "Prepared single-line CHANGELOG.md date fix",
      }),
    };

    const config: AppConfig = {
      githubToken: "test-token",
      monitorRepo: "Azure/azure-sdk-for-js",
      monitorIntervalMs: 1000,
      monitorPrLimit: 10,
      monitorPrMaxAgeDays: 7,
      stateStore: "file",
      stateFile,
      azureStorageTableName: "prmonitorstate",
      foundryProjectEndpoint: "https://example.services.ai.azure.com/api/projects/poc",
      foundryApiVersion: "2025-11-15-preview",
      foundryTriageAgentName: "triage",
      foundryFixAgentName: "fix",
      foundryModelDeployment: "gpt-4.1",
      foundryTriageModelDeployment: "gpt-4.1",
      foundryFixModelDeployment: "gpt-4.1",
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
    };

    // Preview mode: fetches file, invokes Fix Agent, renders analysis & edits, never dispatches.
    const previewOrchestrator = new PrMonitorOrchestrator(
      config,
      github,
      foundry,
      new FileStateStore(stateFile),
    );
    const previewSummary = await previewOrchestrator.processPr(pr);
    const rendered = formatSummary(previewSummary);

    expect(github.getFileContent).toHaveBeenCalledWith(
      "Azure/azure-sdk-for-js",
      "sdk/containerservice/arm-containerservice/CHANGELOG.md",
      pr.headSha,
    );
    expect(foundry.dispatchFix).toHaveBeenCalledWith(
      sdkFinding,
      sdkTriage,
      expect.objectContaining({
        targetFilePath: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
        targetFileContent: expect.stringContaining("2026-13-45"),
      }),
    );
    expect(github.dispatchWorkflow).not.toHaveBeenCalled();
    expect(rendered).toContain("[FIX ANALYSIS] CHANGELOG.md header uses invalid month/day 2026-13-45.");
    expect(rendered).toContain("[FIX EDITS] 1 edit(s) targeting:");

    // Action carries serialized edits and strict draft-only invariants.
    const action = buildSdkFixWorkflowAction(sdkFinding, sdkTriage, config, {
      targetRepo: "Azure/azure-sdk-for-js",
      rootCauseAnalysis: "CHANGELOG.md header uses invalid month/day 2026-13-45.",
      edits,
      validationCommand: "pnpm --filter @azure/arm-containerservice build",
      reason: "Prepared single-line CHANGELOG.md date fix",
    });
    expect(action.workflowInputs?.edits_json).toBe(JSON.stringify(edits));
    expect(action.workflowInputs?.draft_only).toBe("true");
    expect(action.workflowInputs?.auto_approve).toBe("false");
    expect(action.workflowInputs?.auto_merge).toBe("false");
  });

  it("tracks confirmed codegen issues under Azure/typespec-azure#6492 and hands off to Fix Agent", async () => {
    const tmpDir = createTempRepo();
    const stateFile = path.join(tmpDir, "state.json");
    const pr: PullRequestSummary = {
      number: 41199,
      title: "[AutoPR @azure-arm-compute]-generated-from-SDK Generation",
      url: "https://github.com/Azure/azure-sdk-for-js/pull/41199",
      headSha: "sha41199",
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    };

    const codegenFinding: ReviewFinding = {
      ...sdkFinding,
      findingId: "review_comment:9100",
      prNumber: 41199,
      prTitle: pr.title,
      prUrl: pr.url,
      headSha: pr.headSha,
      commentId: 9100,
      path: "sdk/compute/arm-compute/src/models/models.ts",
      body: "Generated serializer omits null handling for discriminated union subtypes.",
    };

    const codegenTriage: TriageResult = {
      findingId: codegenFinding.findingId,
      verdict: "confirmed_issue",
      confidence: "high",
      owner: "codegen",
      targetRepo: "Azure/typespec-azure",
      evidence: "typespec-ts emitter omits null check in discriminated union serializer.",
      fixTarget: "packages/typespec-ts/src/modular/serialization/buildSerializerFunction.ts",
      needsHumanEscalation: false,
    };

    const github = {
      listOpenJsAutoPrs: vi.fn().mockResolvedValue([pr]),
      getPullRequest: vi.fn().mockResolvedValue(pr),
      getPrContext: vi.fn().mockResolvedValue({ pr, changedFiles: [codegenFinding.path!] }),
      collectPrFindings: vi.fn().mockResolvedValue([codegenFinding]),
      listSubIssues: vi.fn().mockResolvedValue([]),
      createIssue: vi.fn().mockResolvedValue({
        id: 990001,
        number: 6501,
        title: "[typespec-ts] typespec-ts emitter omits null check in discriminated union serializer.",
        body: "Tracked as a sub-issue of Azure/typespec-azure#6492.",
        state: "open",
        html_url: "https://github.com/Azure/typespec-azure/issues/6501",
      }),
      addSubIssue: vi.fn().mockResolvedValue(undefined),
      replyToReviewComment: vi.fn(),
      createIssueComment: vi.fn(),
    };

    const foundry: FoundryAgentClient = {
      setupAgents: vi.fn().mockResolvedValue([]),
      triageFinding: vi.fn().mockResolvedValue(codegenTriage),
      dispatchFix: vi.fn().mockResolvedValue({
        findingId: codegenFinding.findingId,
        status: "dispatched",
        owner: "codegen",
        targetRepo: "Azure/typespec-azure",
        canFixDirectly: true,
        rootCauseAnalysis: "Missing null guard in buildSerializerFunction for union variants.",
        reason: "Can be fixed directly in typespec-ts serializer generator.",
      }),
    };

    const baseConfig: AppConfig = {
      githubToken: "test-token",
      monitorRepo: "Azure/azure-sdk-for-js",
      monitorIntervalMs: 1000,
      monitorPrLimit: 10,
      monitorPrMaxAgeDays: 7,
      stateStore: "file",
      stateFile,
      azureStorageTableName: "prmonitorstate",
      foundryProjectEndpoint: "https://example.services.ai.azure.com/api/projects/poc",
      foundryApiVersion: "2025-11-15-preview",
      foundryTriageAgentName: "triage",
      foundryFixAgentName: "fix",
      foundryModelDeployment: "gpt-4.1",
      foundryTriageModelDeployment: "gpt-4.1",
      foundryFixModelDeployment: "gpt-4.1",
      dryRun: false,
      postGithubActions: false,
      enabledFixOwners: new Set(["sdk", "codegen"]),
      escalationMention: "@MaryGao",
      toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
      toolingIssueLabels: ["Mgmt"],
      codegenEpicIssue: "Azure/typespec-azure#6492",
      codegenIssueLabels: ["emitter:typescript", "external:mgmt"],
      sdkFixWorkflowRepo: "MaryGao/azure-sdk-autofix",
      sdkFixWorkflowFile: "sdk-autofix-draft-pr.yml",
      sdkFixWorkflowRef: "main",
    };

    // Preview mode: checks #6492 sub-issues, runs Fix Agent analysis, writes nothing.
    const previewOrch = new PrMonitorOrchestrator(
      baseConfig,
      github,
      foundry,
      new FileStateStore(stateFile),
    );
    const preview = await previewOrch.processPr(pr);
    const rendered = formatSummary(preview);

    expect(github.listSubIssues).toHaveBeenCalledWith("Azure/typespec-azure", 6492);
    expect(foundry.dispatchFix).toHaveBeenCalledTimes(1);
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(rendered).toContain("create_codegen_subissue");
    expect(rendered).toContain("Azure/typespec-azure#6492");
    expect(rendered).toContain("(canFixDirectly=true)");

    // Apply mode: creates sub-issue under Azure/typespec-azure#6492.
    const applyStateFile = path.join(tmpDir, "state-apply.json");
    const applyOrch = new PrMonitorOrchestrator(
      { ...baseConfig, stateFile: applyStateFile, postGithubActions: true },
      github,
      foundry,
      new FileStateStore(applyStateFile),
    );
    const applied = await applyOrch.processPr(pr);

    expect(github.createIssue).toHaveBeenCalledWith(
      "Azure/typespec-azure",
      expect.stringContaining("[typespec-ts]"),
      expect.stringContaining("Azure/typespec-azure#6492"),
      ["emitter:typescript", "external:mgmt"],
    );
    expect(github.addSubIssue).toHaveBeenCalledWith("Azure/typespec-azure", 6492, 990001);
    expect(applied.fixes[0].linkedIssueUrl).toBe("https://github.com/Azure/typespec-azure/issues/6501");
  });

  it("tracks canFixDirectly=false issues for manual triage and detects new issue conclusions", async () => {
    const tmpDir = createTempRepo();
    const stateFile = path.join(tmpDir, "state-monitor.json");
    const pr: PullRequestSummary = {
      number: 41189,
      title: "[AutoPR @azure-arm-machinelearning]-generated-from-SDK Generation",
      url: "https://github.com/Azure/azure-sdk-for-js/pull/41189",
      headSha: "sha41189",
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    };

    const finding: ReviewFinding = {
      ...sdkFinding,
      findingId: "review_comment:9200",
      prNumber: 41189,
      prTitle: pr.title,
      prUrl: pr.url,
      headSha: pr.headSha,
      commentId: 9200,
    };

    const triage: TriageResult = {
      findingId: finding.findingId,
      verdict: "confirmed_issue",
      confidence: "high",
      owner: "tooling",
      targetRepo: "Azure/azure-sdk-for-js",
      evidence: "Policy decision needed for writable-to-readonly major version bump.",
      needsHumanEscalation: false,
    };

    const github = {
      listOpenJsAutoPrs: vi.fn().mockResolvedValue([pr]),
      getPullRequest: vi.fn().mockResolvedValue(pr),
      getPrContext: vi.fn().mockResolvedValue({ pr, changedFiles: ["CHANGELOG.md"] }),
      collectPrFindings: vi.fn().mockResolvedValue([finding]),
      listSubIssues: vi.fn().mockResolvedValue([]),
      createIssue: vi.fn().mockResolvedValue({
        id: 777001,
        number: 41300,
        title: "[Tooling] Policy decision needed",
        body: "Tracked under #41193",
        state: "open",
        comments: 0,
        html_url: "https://github.com/Azure/azure-sdk-for-js/issues/41300",
      }),
      addSubIssue: vi.fn().mockResolvedValue(undefined),
      replyToReviewComment: vi.fn().mockResolvedValue({
        html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#discussion_r9201",
      }),
      createIssueComment: vi.fn(),
      dispatchWorkflow: vi.fn(),
      getIssue: vi.fn().mockResolvedValue({
        id: 777001,
        number: 41300,
        title: "[Tooling] Policy decision needed",
        body: "Tracked under #41193",
        state: "open",
        comments: 1,
        html_url: "https://github.com/Azure/azure-sdk-for-js/issues/41300",
      }),
      listIssueComments: vi.fn().mockResolvedValue([
        {
          id: 555,
          author: "MaryGao",
          body: "Conclusion: treat writable-to-readonly as major bump in changelog tool.",
          createdAt: "2026-12-23T00:00:00Z",
          url: "https://github.com/Azure/azure-sdk-for-js/issues/41300#issuecomment-555",
        },
      ]),
    };

    const foundry: FoundryAgentClient = {
      setupAgents: vi.fn().mockResolvedValue([]),
      triageFinding: vi.fn().mockResolvedValue(triage),
      dispatchFix: vi.fn().mockResolvedValue({
        findingId: finding.findingId,
        status: "awaiting_conclusion",
        owner: "tooling",
        targetRepo: "Azure/azure-sdk-for-js",
        canFixDirectly: false,
        rootCauseAnalysis: "Requires human policy decision before modifying changelog tool.",
        reason: "Needs manual triage conclusion first.",
      }),
    };

    const state = new FileStateStore(stateFile);
    const orchestrator = new PrMonitorOrchestrator(
      {
        githubToken: "test-token",
        monitorRepo: "Azure/azure-sdk-for-js",
        monitorIntervalMs: 1000,
        monitorPrLimit: 10,
        monitorPrMaxAgeDays: 7,
        stateStore: "file",
        stateFile,
        azureStorageTableName: "prmonitorstate",
        foundryProjectEndpoint: "https://example.services.ai.azure.com/api/projects/poc",
        foundryApiVersion: "2025-11-15-preview",
        foundryTriageAgentName: "triage",
        foundryFixAgentName: "fix",
        foundryModelDeployment: "gpt-4.1",
        foundryTriageModelDeployment: "gpt-4.1",
        foundryFixModelDeployment: "gpt-4.1",
        dryRun: false,
        postGithubActions: true,
        enabledFixOwners: new Set(["sdk", "tooling"]),
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        toolingIssueLabels: ["Mgmt"],
        codegenEpicIssue: "Azure/typespec-azure#6492",
        codegenIssueLabels: ["emitter:typescript", "external:mgmt"],
        sdkFixWorkflowRepo: "MaryGao/azure-sdk-autofix",
        sdkFixWorkflowFile: "sdk-autofix-draft-pr.yml",
        sdkFixWorkflowRef: "main",
      },
      github,
      foundry,
      state,
    );

    const summary = await orchestrator.processPr(pr);
    expect(summary.fixes[0].canFixDirectly).toBe(false);
    expect(summary.fixes[0].status).toBe("awaiting_conclusion");
    expect(github.dispatchWorkflow).not.toHaveBeenCalled();

    // Linked issue is automatically tracked for conclusion monitoring.
    const tracked = await state.listMonitoredIssues();
    expect(tracked).toHaveLength(1);
    expect(tracked[0].issueUrl).toBe("https://github.com/Azure/azure-sdk-for-js/issues/41300");

    // Subsequent monitor sweep detects MaryGao's new triage conclusion comment.
    const updates = await checkMonitoredIssues(state, github);
    expect(updates).toHaveLength(1);
    expect(updates[0].newComments).toHaveLength(1);
    expect(updates[0].newComments[0].author).toBe("MaryGao");
    expect(updates[0].record.hasNewConclusion).toBe(true);

    // Next check with no new comments reports 0 updates.
    const secondCheck = await checkMonitoredIssues(state, github);
    expect(secondCheck).toHaveLength(0);
  });
});
