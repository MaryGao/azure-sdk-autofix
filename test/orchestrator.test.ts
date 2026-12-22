import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppConfig } from "../src/config.js";
import { FoundryAgentClient } from "../src/foundry.js";
import {
  classifyFindingSource,
  isJsMgmtAutoPr,
  isNoiseComment,
  PullRequestSummary,
} from "../src/github.js";
import { PrMonitorOrchestrator, shouldDispatchFix } from "../src/orchestrator.js";
import { ReviewFinding, TriageResult } from "../src/schemas.js";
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

function makeConfig(stateFile: string): AppConfig {
  return {
    githubToken: "test-token",
    monitorRepo: "Azure/azure-sdk-for-js",
    monitorIntervalMs: 1000,
    monitorPrLimit: 10,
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
});
