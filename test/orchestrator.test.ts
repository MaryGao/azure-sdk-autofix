import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppConfig } from "../src/config.js";
import { FoundryAgentClient } from "../src/foundry.js";
import {
  classifyFindingSource,
  deduplicateFindings,
  GitHubApiError,
  GitHubClient,
  isJsMgmtAutoPr,
  isNoiseComment,
  parseNextPageUrl,
  PullRequestSummary,
} from "../src/github.js";
import { formatSummary, PrMonitorOrchestrator, shouldDispatchFix } from "../src/orchestrator.js";
import { ReviewFinding, TriageResult } from "../src/schemas.js";
import {
  AzureTableStateStore,
  createStateStore,
  FileStateStore,
  PrStateTableEntity,
  sanitizeTableKey,
  TableClientLike,
} from "../src/state.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeConfig(stateFile: string): AppConfig {
  return {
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
    sdkFixWorkflowFile: "sdk-autofix-draft-pr.yml",
    sdkFixWorkflowRef: "main",
  };
}

describe("GitHub PR and comment filtering", () => {
  it("identifies JS management-plane AutoPRs", () => {
    expect(
      isJsMgmtAutoPr({
        author: "azure-sdk-automation[bot]",
        title: "[AutoPR @azure-arm-containerservice]-generated-from-SDK Generation - JS-7208517",
        labels: ["Mgmt", "auto-release"],
      }),
    ).toBe(true);

    expect(
      isJsMgmtAutoPr({
        author: "some-engineer",
        title: "Fix storage bug",
        labels: ["Storage"],
      }),
    ).toBe(false);
  });

  it("classifies review sources and filters CI status noise", () => {
    expect(classifyFindingSource("copilot-pull-request-reviewer[bot]")).toBe("copilot-code-review");
    expect(classifyFindingSource("github-actions[bot]")).toBe("agentic-workflow");
    expect(classifyFindingSource("MaryGao")).toBe("human");

    expect(isNoiseComment("azure-pipelines[bot]", "Azure Pipelines status")).toBe(true);
    expect(isNoiseComment("github-actions[bot]", "## Next Steps to Merge\n- CodeQL")).toBe(true);
    expect(
      isNoiseComment("MaryGao", "Confirmed as a tooling issue, tracked in https://example.com\n\n<!-- azure-sdk-autofix -->"),
    ).toBe(true);
    expect(
      isNoiseComment("MaryGao", "@MaryGao — Needs human investigation (undetermined, owner=unknown)."),
    ).toBe(true);
    expect(
      isNoiseComment(
        "copilot-pull-request-reviewer[bot]",
        "### Needs a closer look\nMissing changelog entry.",
      ),
    ).toBe(false);
  });
});

describe("Fix dispatch safety gate", () => {
  const baseTriage: TriageResult = {
    findingId: "review:1",
    verdict: "confirmed_issue",
    confidence: "high",
    owner: "sdk",
    evidence: "Missing export in index.ts",
    needsHumanEscalation: false,
  };

  it("allows confirmed issues for enabled owners without escalation", () => {
    expect(shouldDispatchFix(baseTriage, new Set(["sdk"])).allowed).toBe(true);
  });

  it("blocks false positives, no_issue, undetermined findings, escalations, and disabled owners", () => {
    expect(
      shouldDispatchFix({ ...baseTriage, verdict: "false_positive" }, new Set(["sdk"])).allowed,
    ).toBe(false);
    expect(
      shouldDispatchFix({ ...baseTriage, verdict: "no_issue", owner: "none" }, new Set(["sdk"]))
        .allowed,
    ).toBe(false);
    expect(
      shouldDispatchFix({ ...baseTriage, verdict: "undetermined" }, new Set(["sdk"])).allowed,
    ).toBe(false);
    expect(
      shouldDispatchFix({ ...baseTriage, needsHumanEscalation: true }, new Set(["sdk"])).allowed,
    ).toBe(false);
    expect(
      shouldDispatchFix({ ...baseTriage, owner: "codegen" }, new Set(["sdk"])).allowed,
    ).toBe(false);
    expect(
      shouldDispatchFix({ ...baseTriage, owner: "service_team" }, new Set(["sdk", "tooling"]))
        .allowed,
    ).toBe(false);
    expect(
      shouldDispatchFix({ ...baseTriage, owner: "tooling" }, new Set(["sdk", "tooling"])).allowed,
    ).toBe(true);
  });
});

describe("PrMonitorOrchestrator idempotency and routing", () => {
  it("processes new comments once and only dispatches eligible confirmed fixes", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "js-sdk-poc-"));
    tempDirs.push(tmpDir);
    const stateFile = path.join(tmpDir, "state.json");

    const pr: PullRequestSummary = {
      number: 41191,
      title: "[AutoPR @azure-arm-containerservice]-generated-from-SDK Generation",
      url: "https://github.com/Azure/azure-sdk-for-js/pull/41191",
      headSha: "abc123",
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "Spec PR: https://github.com/Azure/azure-rest-api-specs/pull/99999",
    };

    const findings: ReviewFinding[] = [
      {
        findingId: "review_comment:101",
        repo: "Azure/azure-sdk-for-js",
        prNumber: 41191,
        prTitle: pr.title,
        prUrl: pr.url,
        headSha: pr.headSha,
        source: "copilot-code-review",
        kind: "review_comment",
        author: "copilot-pull-request-reviewer[bot]",
        commentId: 101,
        path: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
        line: 5,
        body: "Changelog release date is malformed.",
        createdAt: "2026-12-22T01:00:00Z",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41191#discussion_r101",
      },
      {
        findingId: "review:102",
        repo: "Azure/azure-sdk-for-js",
        prNumber: 41191,
        prTitle: pr.title,
        prUrl: pr.url,
        headSha: pr.headSha,
        source: "agentic-workflow",
        kind: "review",
        author: "github-actions[bot]",
        commentId: 102,
        body: "Additive API change looks fine.",
        createdAt: "2026-12-22T01:05:00Z",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41191#pullrequestreview-102",
      },
    ];

    const github = {
      listOpenJsAutoPrs: vi.fn().mockResolvedValue([pr]),
      getPullRequest: vi.fn().mockResolvedValue(pr),
      getPrContext: vi.fn().mockResolvedValue({ pr, changedFiles: ["CHANGELOG.md"] }),
      collectPrFindings: vi.fn().mockResolvedValue(findings),
    };

    const foundry: FoundryAgentClient = {
      setupAgents: vi.fn().mockResolvedValue([]),
      triageFinding: vi.fn().mockImplementation(async (finding: ReviewFinding) => {
        if (finding.findingId === "review_comment:101") {
          return {
            findingId: finding.findingId,
            verdict: "confirmed_issue",
            confidence: "high",
            owner: "sdk",
            evidence: "Invalid changelog date format",
            fixTarget: "sdk/containerservice/arm-containerservice/CHANGELOG.md",
            validationPlan: "Run changelog check",
            needsHumanEscalation: false,
          };
        }
        return {
          findingId: finding.findingId,
          verdict: "false_positive",
          confidence: "high",
          owner: "tooling",
          evidence: "Informational summary, not a defect",
          needsHumanEscalation: false,
        };
      }),
      dispatchFix: vi.fn().mockResolvedValue({
        findingId: "review_comment:101",
        status: "dispatched",
        owner: "sdk",
        targetRepo: "Azure/azure-sdk-for-js",
        reason: "Opened draft PR for changelog fix",
      }),
    };

    const state = new FileStateStore(stateFile);
    const orchestrator = new PrMonitorOrchestrator(makeConfig(stateFile), github, foundry, state);

    const firstRun = await orchestrator.processPr(pr);
    expect(firstRun.newFindings).toBe(2);
    expect(foundry.triageFinding).toHaveBeenCalledTimes(2);
    expect(foundry.dispatchFix).toHaveBeenCalledTimes(1);

    // Second run on the same PR with no new comments should skip everything.
    const secondRun = await orchestrator.processPr(pr);
    expect(secondRun.newFindings).toBe(0);
    expect(foundry.triageFinding).toHaveBeenCalledTimes(2);
    expect(foundry.dispatchFix).toHaveBeenCalledTimes(1);

    // Non-Mgmt PRs are strictly out of scope and skipped before collecting findings.
    const nonMgmtPr: PullRequestSummary = {
      ...pr,
      number: 41200,
      title: "[AutoPR @azure-storage-blob]-generated-from-SDK Generation",
      labels: ["Storage"],
    };
    const skippedRun = await orchestrator.processPr(nonMgmtPr);
    expect(skippedRun.totalFindings).toBe(0);
    expect(skippedRun.newFindings).toBe(0);
    expect(github.collectPrFindings).toHaveBeenCalledTimes(2);
  });

  it("re-triages confirmed_issue and undetermined findings on headSha change while skipping no_issue and false_positive", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "js-sdk-poc-"));
    tempDirs.push(tmpDir);
    const stateFile = path.join(tmpDir, "state.json");

    const prV1: PullRequestSummary = {
      number: 41189,
      title: "[AutoPR @azure-arm-machinelearning]-generated-from-SDK Generation",
      url: "https://github.com/Azure/azure-sdk-for-js/pull/41189",
      headSha: "sha-111111111111",
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    };

    const makeFinding = (
      findingId: string,
      commentId: number,
      headSha: string,
    ): ReviewFinding => ({
      findingId,
      repo: "Azure/azure-sdk-for-js",
      prNumber: 41189,
      prTitle: prV1.title,
      prUrl: prV1.url,
      headSha,
      source: "copilot-code-review",
      kind: "review_comment",
      author: "Copilot",
      commentId,
      path: "sdk/machinelearning/arm-machinelearning/src/models/models.ts",
      line: 10,
      body: `Finding ${findingId}`,
      createdAt: "2026-12-22T01:00:00Z",
      url: `https://github.com/Azure/azure-sdk-for-js/pull/41189#discussion_r${commentId}`,
    });

    const findingsFor = (sha: string) => [
      makeFinding("review_comment:1", 1, sha), // confirmed_issue -> re-triage on new sha
      makeFinding("review_comment:2", 2, sha), // undetermined -> re-triage on new sha
      makeFinding("review_comment:3", 3, sha), // no_issue -> stay skipped
      makeFinding("review_comment:4", 4, sha), // false_positive -> stay skipped
    ];

    const github = {
      listOpenJsAutoPrs: vi.fn(),
      getPullRequest: vi.fn(),
      getPrContext: vi.fn().mockImplementation(async (_repo: string, pr: PullRequestSummary) => ({
        pr,
        changedFiles: ["models.ts"],
      })),
      collectPrFindings: vi.fn().mockImplementation(async (_repo: string, pr: PullRequestSummary) =>
        findingsFor(pr.headSha),
      ),
    };

    const foundry: FoundryAgentClient = {
      setupAgents: vi.fn().mockResolvedValue([]),
      triageFinding: vi.fn().mockImplementation(async (finding: ReviewFinding) => {
        if (finding.findingId === "review_comment:1") {
          return {
            findingId: finding.findingId,
            verdict: "confirmed_issue",
            confidence: "high",
            owner: "tooling",
            evidence: "Breaking change missing in changelog",
            needsHumanEscalation: false,
          };
        }
        if (finding.findingId === "review_comment:2") {
          return {
            findingId: finding.findingId,
            verdict: "undetermined",
            confidence: "medium",
            owner: "unknown",
            evidence: "Needs human check",
            needsHumanEscalation: true,
          };
        }
        if (finding.findingId === "review_comment:3") {
          return {
            findingId: finding.findingId,
            verdict: "no_issue",
            confidence: "high",
            owner: "none",
            evidence: "Clean",
            needsHumanEscalation: false,
          };
        }
        return {
          findingId: finding.findingId,
          verdict: "false_positive",
          confidence: "high",
          owner: "tooling",
          evidence: "Overly strict rule",
          needsHumanEscalation: false,
        };
      }),
      dispatchFix: vi.fn(),
    };

    const state = new FileStateStore(stateFile);
    const orchestrator = new PrMonitorOrchestrator(makeConfig(stateFile), github, foundry, state);

    const run1 = await orchestrator.processPr(prV1);
    expect(run1.newFindings).toBe(4);
    expect(run1.headShaChanged).toBe(false);
    expect(run1.retriagedFindings).toBe(0);

    // Same headSha -> nothing re-processed
    const run2 = await orchestrator.processPr(prV1);
    expect(run2.newFindings).toBe(0);
    expect(run2.headShaChanged).toBe(false);

    // New commit pushed with no new comments -> previously reviewed comment IDs stay skipped
    const prV2: PullRequestSummary = { ...prV1, headSha: "sha-222222222222" };
    const run3 = await orchestrator.processPr(prV2);
    expect(run3.headShaChanged).toBe(true);
    expect(run3.newFindings).toBe(0);
    expect(run3.retriagedFindings).toBe(0);
    expect(formatSummary(run3)).toContain("PREVIEW (no GitHub comments posted");

    // Only a brand-new comment ID is triaged
    const newComment = makeFinding("review_comment:5", 5, prV2.headSha);
    github.collectPrFindings.mockResolvedValue([...findingsFor(prV2.headSha), newComment]);
    const run4 = await orchestrator.processPr(prV2);
    expect(run4.newFindings).toBe(1);
    expect(run4.triaged.map((t) => t.findingId)).toEqual(["review_comment:5"]);

    // Subsequent poll -> nothing re-processed
    const run5 = await orchestrator.processPr(prV2);
    expect(run5.newFindings).toBe(0);
    expect(run5.headShaChanged).toBe(false);
  });

  it("isolates per-PR and per-finding errors so failures do not abort sweeps or mark failed findings processed", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "js-sdk-poc-"));
    tempDirs.push(tmpDir);
    const stateFile = path.join(tmpDir, "state.json");

    const failingPr: PullRequestSummary = {
      number: 41001,
      title: "[AutoPR @azure-arm-fail]-generated",
      url: "https://github.com/Azure/azure-sdk-for-js/pull/41001",
      headSha: "fail-sha",
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    };
    const healthyPr: PullRequestSummary = {
      number: 41002,
      title: "[AutoPR @azure-arm-ok]-generated",
      url: "https://github.com/Azure/azure-sdk-for-js/pull/41002",
      headSha: "ok-sha",
      author: "azure-sdk-automation[bot]",
      labels: ["Mgmt"],
      body: "",
    };

    const findings: ReviewFinding[] = [
      {
        findingId: "review_comment:201",
        repo: "Azure/azure-sdk-for-js",
        prNumber: 41002,
        prTitle: healthyPr.title,
        prUrl: healthyPr.url,
        headSha: healthyPr.headSha,
        source: "copilot-code-review",
        kind: "review_comment",
        author: "Copilot",
        commentId: 201,
        body: "Will throw transient Foundry error",
        createdAt: "2026-12-22T01:00:00Z",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41002#discussion_r201",
      },
      {
        findingId: "review_comment:202",
        repo: "Azure/azure-sdk-for-js",
        prNumber: 41002,
        prTitle: healthyPr.title,
        prUrl: healthyPr.url,
        headSha: healthyPr.headSha,
        source: "copilot-code-review",
        kind: "review_comment",
        author: "Copilot",
        commentId: 202,
        body: "Clean sibling finding",
        createdAt: "2026-12-22T01:01:00Z",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41002#discussion_r202",
      },
    ];

    const github = {
      listOpenJsAutoPrs: vi.fn().mockResolvedValue([failingPr, healthyPr]),
      getPullRequest: vi.fn(),
      getPrContext: vi.fn().mockResolvedValue({ pr: healthyPr, changedFiles: [] }),
      collectPrFindings: vi.fn().mockImplementation(async (_repo: string, pr: PullRequestSummary) => {
        if (pr.number === 41001) {
          throw new Error("Simulated PR fetch failure");
        }
        return findings;
      }),
    };

    const foundry: FoundryAgentClient = {
      setupAgents: vi.fn().mockResolvedValue([]),
      triageFinding: vi.fn().mockImplementation(async (finding: ReviewFinding) => {
        if (finding.findingId === "review_comment:201") {
          throw new Error("Transient Foundry 503");
        }
        return {
          findingId: finding.findingId,
          verdict: "no_issue",
          confidence: "high",
          owner: "none",
          evidence: "No issue",
          needsHumanEscalation: false,
        };
      }),
      dispatchFix: vi.fn(),
    };

    const state = new FileStateStore(stateFile);
    const orchestrator = new PrMonitorOrchestrator(makeConfig(stateFile), github, foundry, state);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const summaries = await orchestrator.runSweep();
      expect(summaries).toHaveLength(1);
      expect(summaries[0].prNumber).toBe(41002);
      expect(summaries[0].triaged.map((t) => t.findingId)).toEqual(["review_comment:202"]);
      expect(summaries[0].failedFindings).toEqual([
        { findingId: "review_comment:201", error: "Transient Foundry 503" },
      ]);
      expect(formatSummary(summaries[0])).toContain("Failed Findings (will retry on next sweep):");

      // Failed finding must NOT be marked processed; succeeded finding MUST be marked processed.
      expect(await state.hasProcessedFinding(41002, "review_comment:201", healthyPr.headSha)).toBe(
        false,
      );
      expect(await state.hasProcessedFinding(41002, "review_comment:202", healthyPr.headSha)).toBe(
        true,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("Finding deduplication (#41189 vs #41191)", () => {
  const basePr = {
    repo: "Azure/azure-sdk-for-js",
    prNumber: 41189,
    prTitle: "[AutoPR @azure-arm-machinelearning]-generated",
    prUrl: "https://github.com/Azure/azure-sdk-for-js/pull/41189",
    headSha: "d4bc366a39159dfa69b749eded1e470774179533",
    createdAt: "2026-12-22T00:09:34Z",
  };

  it("drops Copilot and mgmt-reviewer top-level review summaries when inline review comments exist for the same review", () => {
    const findings: ReviewFinding[] = [
      {
        ...basePr,
        findingId: "review:6448856104",
        source: "copilot-code-review",
        kind: "review",
        author: "copilot-pull-request-reviewer[bot]",
        commentId: 6448856104,
        body: "### Changes recommended\nSummary of inline comment.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#pullrequestreview-6448856104",
      },
      {
        ...basePr,
        findingId: "review_comment:5008137223",
        source: "copilot-code-review",
        kind: "review_comment",
        author: "Copilot",
        commentId: 5008137223,
        reviewId: 6448856104,
        path: "sdk/machinelearning/arm-machinelearning/src/models/models.ts",
        line: 2799,
        body: "Making provisioningState readonly is a source-breaking change.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#discussion_r5008137223",
      },
      {
        ...basePr,
        findingId: "review:6450774194",
        source: "agentic-workflow",
        kind: "review",
        author: "github-actions[bot]",
        commentId: 6450774194,
        body: "Found one public API design issue.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#pullrequestreview-6450774194",
      },
      {
        ...basePr,
        findingId: "review_comment:5009760509",
        source: "agentic-workflow",
        kind: "review_comment",
        author: "github-actions[bot]",
        commentId: 5009760509,
        reviewId: 6450774194,
        path: "sdk/machinelearning/arm-machinelearning/review/arm-machinelearning-node.api.md",
        line: 6306,
        body: "Design Concern: provisioningState became readonly.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41189#discussion_r5009760509",
      },
    ];

    const deduped = deduplicateFindings(findings);
    expect(deduped.map((item) => item.findingId)).toEqual([
      "review_comment:5008137223",
      "review_comment:5009760509",
    ]);
  });

  it("keeps standalone overview-only reviews (#41191) and human top-level reviews", () => {
    const findings: ReviewFinding[] = [
      {
        ...basePr,
        prNumber: 41191,
        findingId: "review:6451136742",
        source: "copilot-code-review",
        kind: "review",
        author: "copilot-pull-request-reviewer[bot]",
        commentId: 6451136742,
        body: "### Needs a closer look\nNo concrete defect reported.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41191#pullrequestreview-6451136742",
      },
      {
        ...basePr,
        prNumber: 41191,
        findingId: "review:6452019097",
        source: "agentic-workflow",
        kind: "review",
        author: "github-actions[bot]",
        commentId: 6452019097,
        body: "The public API changes are additive.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41191#pullrequestreview-6452019097",
      },
      {
        ...basePr,
        prNumber: 41191,
        findingId: "review:7001",
        source: "human",
        kind: "review",
        author: "MaryGao",
        commentId: 7001,
        body: "Overall looks good except one nit inline.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41191#pullrequestreview-7001",
      },
      {
        ...basePr,
        prNumber: 41191,
        findingId: "review_comment:7002",
        source: "human",
        kind: "review_comment",
        author: "MaryGao",
        commentId: 7002,
        reviewId: 7001,
        path: "README.md",
        line: 10,
        body: "Minor typo here.",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41191#discussion_r7002",
      },
    ];

    const deduped = deduplicateFindings(findings);
    expect(deduped.map((item) => item.findingId)).toEqual([
      "review:6451136742",
      "review:6452019097",
      "review:7001",
      "review_comment:7002",
    ]);
  });
});

describe("GitHubClient pagination and retry reliability", () => {
  it("parses Link rel=next headers and paginates listOpenJsAutoPrs across pages", async () => {
    expect(
      parseNextPageUrl(
        '<https://api.github.com/repos/Azure/azure-sdk-for-js/pulls?page=2>; rel="next", <https://api.github.com/repos/Azure/azure-sdk-for-js/pulls?page=5>; rel="last"',
      ),
    ).toBe("https://api.github.com/repos/Azure/azure-sdk-for-js/pulls?page=2");
    expect(parseNextPageUrl('<https://api.github.com/x?page=1>; rel="prev"')).toBeUndefined();

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("page=2")) {
        return new Response(
          JSON.stringify([
            {
              number: 41191,
              title: "[AutoPR @azure-arm-containerservice]-generated",
              html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41191",
              body: "",
              head: { sha: "sha-2" },
              user: { login: "azure-sdk-automation[bot]" },
              labels: [{ name: "Mgmt" }],
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify([
          {
            number: 41200,
            title: "Unrelated human PR",
            html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41200",
            body: "",
            head: { sha: "sha-1" },
            user: { login: "someone" },
            labels: [{ name: "Storage" }],
          },
        ]),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            link: '<https://api.github.com/repos/Azure/azure-sdk-for-js/pulls?state=open&page=2>; rel="next"',
          },
        },
      );
    });

    const client = new GitHubClient("tok", {
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });

    const prs = await client.listOpenJsAutoPrs("Azure/azure-sdk-for-js", 5);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(prs.map((p) => p.number)).toEqual([41191]);
  });

  it("filters open JS AutoPRs to those opened within the last 7 days and stops paginating past the cutoff", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00Z");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            number: 41191,
            title: "[AutoPR @azure-arm-containerservice]-generated",
            html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41191",
            body: "",
            created_at: "2026-12-20T00:00:00Z",
            head: { sha: "sha-recent" },
            user: { login: "azure-sdk-automation[bot]" },
            labels: [{ name: "Mgmt" }],
          },
          {
            number: 40030,
            title: "[AutoPR @azure-arm-old]-generated",
            html_url: "https://github.com/Azure/azure-sdk-for-js/pull/40030",
            body: "",
            created_at: "2026-12-10T00:00:00Z",
            head: { sha: "sha-old" },
            user: { login: "azure-sdk-automation[bot]" },
            labels: [{ name: "Mgmt" }],
          },
        ]),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            link: '<https://api.github.com/repos/Azure/azure-sdk-for-js/pulls?state=open&page=2>; rel="next"',
          },
        },
      ),
    );

    const client = new GitHubClient("tok", {
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });

    const prs = await client.listOpenJsAutoPrs("Azure/azure-sdk-for-js", 10, 7, nowMs);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(prs.map((p) => p.number)).toEqual([41191]);
  });

  it("retries 429 rate-limit and 503 transient errors with backoff and fails fast on 404", async () => {
    const sleepCalls: number[] = [];
    let attempt = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      attempt++;
      if (attempt === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "2" },
        });
      }
      if (attempt === 2) {
        return new Response("service unavailable", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          number: 41189,
          title: "[AutoPR @azure-arm-machinelearning]-generated",
          html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41189",
          body: "",
          head: { sha: "abc" },
          user: { login: "azure-sdk-automation[bot]" },
          labels: [{ name: "Mgmt" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const client = new GitHubClient("tok", {
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      fetchImpl: fetchMock,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const pr = await client.getPullRequest("Azure/azure-sdk-for-js", 41189);
    expect(pr.number).toBe(41189);
    expect(attempt).toBe(3);
    expect(sleepCalls).toEqual([2000, 200]);

    // 404 must not retry
    const notFoundMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("not found", { status: 404 }),
    );
    const client404 = new GitHubClient("tok", {
      maxRetries: 3,
      fetchImpl: notFoundMock,
      sleepImpl: async () => {},
    });
    await expect(client404.getPullRequest("Azure/azure-sdk-for-js", 999999)).rejects.toThrow(
      GitHubApiError,
    );
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });
});

describe("AzureTableStateStore adapter", () => {
  it("persists and reloads PR state with sanitized partition keys and dirty-only upserts", async () => {
    expect(sanitizeTableKey("Azure/azure-sdk-for-js")).toBe("Azure_azure-sdk-for-js");

    const rows = new Map<string, PrStateTableEntity>();
    const createTable = vi.fn().mockRejectedValue({ statusCode: 409 });
    const getEntity = vi.fn().mockImplementation(async (pk: string, rk: string) => {
      const entity = rows.get(`${pk}|${rk}`);
      if (!entity) {
        throw { statusCode: 404 };
      }
      return entity;
    });
    const upsertEntity = vi.fn().mockImplementation(async (entity: PrStateTableEntity) => {
      rows.set(`${entity.partitionKey}|${entity.rowKey}`, entity);
    });

    const fakeClient: TableClientLike = {
      createTable,
      getEntity: getEntity as TableClientLike["getEntity"],
      upsertEntity: upsertEntity as TableClientLike["upsertEntity"],
    };

    const store = new AzureTableStateStore({
      tableName: "prmonitorstate",
      repo: "Azure/azure-sdk-for-js",
      client: fakeClient,
    });

    expect(await store.getPrState(41189)).toBeUndefined();
    expect(await store.hasProcessedFinding(41189, "review_comment:1", "sha-1")).toBe(false);

    await store.recordFindingResult(41189, "sha-1", "review_comment:1", {
      findingId: "review_comment:1",
      verdict: "confirmed_issue",
      confidence: "high",
      owner: "tooling",
      evidence: "Missing breaking change note",
      needsHumanEscalation: false,
    });
    await store.save();

    expect(createTable).toHaveBeenCalledTimes(1);
    expect(upsertEntity).toHaveBeenCalledTimes(1);
    expect(rows.has("Azure_azure-sdk-for-js|pr-41189")).toBe(true);

    // Calling save() again with no changes should not upsert
    await store.save();
    expect(upsertEntity).toHaveBeenCalledTimes(1);

    // New store instance reading from the same backing table skips already-recorded comment IDs
    const reader = new AzureTableStateStore({
      tableName: "prmonitorstate",
      repo: "Azure/azure-sdk-for-js",
      client: fakeClient,
    });
    expect(await reader.hasProcessedFinding(41189, "review_comment:1", "sha-1")).toBe(true);
    expect(await reader.hasProcessedFinding(41189, "review_comment:1", "sha-2")).toBe(true);
    expect(await reader.hasProcessedFinding(41189, "review_comment:2", "sha-2")).toBe(false);

    const fileStore = createStateStore({
      stateStore: "file",
      stateFile: path.join(os.tmpdir(), "unused.json"),
      azureStorageTableName: "prmonitorstate",
      monitorRepo: "Azure/azure-sdk-for-js",
    });
    expect(fileStore).toBeInstanceOf(FileStateStore);
  });
});
