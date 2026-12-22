import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIterativeFixLoop } from "../src/fix/agent-loop.js";
import { classifyIssueConclusion } from "../src/fix/monitor.js";
import { buildOwnerFixWorkflowAction } from "../src/fix/runner.js";
import {
  buildAllowlistedValidationSteps,
  resolveSafePackageDir,
  resolveValidationPreset,
  runAllowlistedValidation,
} from "../src/fix/validation.js";
import { GoldenTriageCase } from "../src/eval.js";
import { AUTOFIX_COMMENT_MARKER, GitHubIssueSummary, PullRequestContext } from "../src/github.js";
import { getLanguageProfile, inferLanguageFromRepo } from "../src/languages.js";
import { computeProductionMetrics, formatProductionMetrics } from "../src/metrics.js";
import { MonitoredIssueRecord, PrStateRecord, ReviewFinding, TriageResult } from "../src/schemas.js";
import { deriveFindingLifecycleStatus } from "../src/state.js";
import { evaluateDeterministicTriageRule } from "../src/triage/rules.js";
import { evaluateSpecBreakingChangeApproval } from "../src/triage/spec-approval.js";
import { buildProposedToolingIssue, resolveToolingSubIssue } from "../src/triage/tooling.js";
import {
  enrichTriageContext,
  extractDiffHunk,
  filterThreadReplies,
  getPackageInfo,
} from "../src/triage/tools.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "autofix-upgrade-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const baseFinding: ReviewFinding = {
  findingId: "review_comment:1001",
  repo: "Azure/azure-sdk-for-js",
  prNumber: 41200,
  prTitle: "[AutoPR @azure-arm-maps]",
  prUrl: "https://github.com/Azure/azure-sdk-for-js/pull/41200",
  headSha: "abc1234567890",
  source: "copilot-code-review",
  kind: "review_comment",
  author: "Copilot",
  commentId: 1001,
  path: "sdk/maps/arm-maps/src/models.ts",
  line: 12,
  body: "Example finding",
  createdAt: "2026-12-22T00:00:00Z",
  url: "https://github.com/Azure/azure-sdk-for-js/pull/41200#discussion_r1001",
};

describe("Phase 1: Allowlisted validation & deterministic triage rules", () => {
  it("maps LLM validation strings strictly to allowlisted presets and rejects unsafe paths", () => {
    expect(resolveValidationPreset("npm run build && npm test; rm -rf /")).toBe("build_and_test");
    expect(resolveValidationPreset("pnpm --filter @azure/arm-maps build")).toBe("build");
    expect(resolveValidationPreset("pytest")).toBe("test");
    expect(resolveValidationPreset("ruff check .")).toBe("lint");
    expect(resolveValidationPreset("go vet ./...")).toBe("lint");
    expect(resolveValidationPreset("lint")).toBe("lint");

    const dir = makeTempDir();
    expect(() => resolveSafePackageDir(dir, "sdk/maps; rm -rf /")).toThrow(/disallowed characters/i);
    expect(() => resolveSafePackageDir(dir, "../outside")).toThrow(/escapes repository root/i);
  });

  it("builds language-specific allowlisted commands for JS, Go, and Python", () => {
    const jsRepo = makeTempDir();
    writeFileSync(path.join(jsRepo, "pnpm-workspace.yaml"), "packages:\n  - sdk/*/*\n");
    mkdirSync(path.join(jsRepo, "sdk/maps/arm-maps"), { recursive: true });
    writeFileSync(
      path.join(jsRepo, "sdk/maps/arm-maps/package.json"),
      JSON.stringify({ name: "@azure/arm-maps", scripts: { build: "tsc", "test:node": "vitest" } }),
    );
    const jsSteps = buildAllowlistedValidationSteps(
      jsRepo,
      "build_and_test",
      "sdk/maps/arm-maps/src/index.ts",
      "js",
    );
    expect(jsSteps.steps.map((s) => `${s.command} ${s.args.join(" ")}`)).toEqual([
      "pnpm run build",
      "pnpm run test:node",
    ]);

    const goRepo = makeTempDir();
    mkdirSync(path.join(goRepo, "sdk/resourcemanager/compute/armcompute"), { recursive: true });
    writeFileSync(
      path.join(goRepo, "sdk/resourcemanager/compute/armcompute/go.mod"),
      "module github.com/Azure/azure-sdk-for-go/sdk/resourcemanager/compute/armcompute\n",
    );
    const goSteps = buildAllowlistedValidationSteps(
      goRepo,
      "build_and_test",
      "sdk/resourcemanager/compute/armcompute/models.go",
      "go",
    );
    expect(goSteps.steps.map((s) => `${s.command} ${s.args.join(" ")}`)).toEqual([
      "go build ./...",
      "go test ./...",
    ]);

    const pyRepo = makeTempDir();
    mkdirSync(path.join(pyRepo, "sdk/compute/azure-mgmt-compute"), { recursive: true });
    writeFileSync(
      path.join(pyRepo, "sdk/compute/azure-mgmt-compute/pyproject.toml"),
      '[project]\nname = "azure-mgmt-compute"\nversion = "33.0.0"\n',
    );
    const pySteps = buildAllowlistedValidationSteps(
      pyRepo,
      "lint",
      "sdk/compute/azure-mgmt-compute/azure/mgmt/compute/models.py",
      "python",
    );
    expect(pySteps.steps.map((s) => `${s.command} ${s.args.join(" ")}`)).toEqual(["ruff check ."]);
  });

  it("aligns deterministic triage rules 100% with golden triage fixtures", () => {
    const fixturePath = path.resolve(process.cwd(), "test/fixtures/triage-cases.json");
    const cases = JSON.parse(readFileSync(fixturePath, "utf8")) as GoldenTriageCase[];
    let hitCount = 0;

    for (const item of cases) {
      const match = evaluateDeterministicTriageRule(item.finding);
      if (!match) {
        continue;
      }
      hitCount++;
      expect(match.result.verdict, item.caseId).toBe(item.expected.verdict);
      if (item.expected.owner) {
        expect(match.result.owner, item.caseId).toBe(item.expected.owner);
      }
      expect(match.result.needsHumanEscalation, item.caseId).toBe(
        item.expected.needsHumanEscalation,
      );
    }

    // Should deterministically catch the LGTM, beta-to-beta, and *Context.ts FP cases.
    expect(hitCount).toBeGreaterThanOrEqual(5);
  });
});

describe("Phase 2: Read-only Triage tools & Hybrid Sub-Issue Dedup", () => {
  it("extracts focused diff hunks, thread replies, and cross-language package metadata", async () => {
    const patch = [
      "@@ -1,3 +1,3 @@",
      " line1",
      "-old1",
      "+new1",
      "@@ -50,4 +50,4 @@",
      " line50",
      "-old52",
      "+new52",
    ].join("\n");
    expect(extractDiffHunk(patch, 52, 80)).toContain("+new52");

    const replies = filterThreadReplies(
      [
        { id: 1001, author: "Copilot", body: "Original", createdAt: "2026-12-22T00:00:00Z", url: "https://example.com/1" },
        { id: 1002, inReplyToId: 1001, author: "MaryGao", body: "Intended change.", createdAt: "2026-12-22T01:00:00Z", url: "https://example.com/2" },
        { id: 2001, author: "Other", body: "Unrelated thread", createdAt: "2026-12-22T02:00:00Z", url: "https://example.com/3" },
      ],
      1001,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0].body).toBe("Intended change.");

    const goPkg = await getPackageInfo(
      "Azure/azure-sdk-for-go",
      "main",
      "sdk/resourcemanager/compute/armcompute/models.go",
      {
        getFileContent: async (_repo, filePath) =>
          filePath.endsWith("go.mod")
            ? "module github.com/Azure/azure-sdk-for-go/sdk/resourcemanager/compute/armcompute\n"
            : "# Release History\n## 6.0.0\n",
      },
    );
    expect(goPkg?.packageDir).toBe("sdk/resourcemanager/compute/armcompute");
    expect(goPkg?.name).toContain("armcompute");

    const ctx: PullRequestContext = {
      pr: {
        number: 41200,
        title: "[AutoPR @azure-arm-maps]",
        url: "https://github.com/Azure/azure-sdk-for-js/pull/41200",
        headSha: "abc1234567890",
        author: "azure-sdk-automation[bot]",
        labels: ["Mgmt"],
        body: "",
      },
      changedFiles: ["sdk/maps/arm-maps/src/models.ts"],
      changedFilePatches: { "sdk/maps/arm-maps/src/models.ts": patch },
    };
    const enriched = await enrichTriageContext(baseFinding, ctx, {
      listPrReviewComments: async () => [
        { id: 1002, inReplyToId: 1001, author: "MaryGao", body: "Already handled", createdAt: "2026-12-22T01:00:00Z", url: "https://example.com/2" },
      ],
      getFileContent: async (_repo, filePath) =>
        filePath.endsWith("package.json")
          ? JSON.stringify({ name: "@azure/arm-maps", version: "3.1.0" })
          : "# Release History\n",
    });
    expect(enriched.triageEvidence?.diffHunk).toBeDefined();
    expect(enriched.triageEvidence?.threadReplies).toHaveLength(1);
    expect(enriched.triageEvidence?.packageInfo?.version).toBe("3.1.0");
  });

  it("uses hybrid dedup judge to catch paraphrased duplicates", async () => {
    const subIssues: GitHubIssueSummary[] = [
      {
        id: 10,
        number: 41195,
        title: "Changelog automation misses readonly property breaking changes",
        body: "Readonly flips are not recorded under Breaking Changes.",
        state: "open",
        html_url: "https://github.com/Azure/azure-sdk-for-js/issues/41195",
      },
    ];
    const triage: TriageResult = {
      findingId: baseFinding.findingId,
      verdict: "confirmed_issue",
      confidence: "high",
      owner: "tooling",
      evidence: "Changelog generator omitted readonly modifier update from release notes.",
      needsHumanEscalation: false,
    };
    const judge = vi.fn().mockResolvedValue({ isDuplicate: true, reason: "Same changelog readonly bug" });

    const resolution = await resolveToolingSubIssue(
      baseFinding,
      triage,
      "Azure/azure-sdk-for-js#41193",
      { listSubIssues: async () => subIssues },
      undefined,
      judge,
    );
    expect(resolution.matchedIssue?.number).toBe(41195);
    expect(judge).toHaveBeenCalledTimes(1);
  });
});

describe("Phase 3: In-runner iterative Fix Agent loop & multi-owner dispatch", () => {
  it("retries after a validation failure and succeeds once tests pass", async () => {
    const repo = makeTempDir();
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { build: "tsc", test: "vitest" } }));
    writeFileSync(path.join(repo, "CHANGELOG.md"), "# Release History\n\n## 1.0.0 (2026-13-45)\n");

    let validationCall = 0;
    const validationRunner = vi.fn(() => {
      validationCall++;
      if (validationCall === 1) {
        return { exitCode: 1, stdout: "", stderr: "Invalid changelog date format: 2026-12-99" };
      }
      return { exitCode: 0, stdout: "All checks passed", stderr: "" };
    });

    const stepProvider = vi.fn(async (input) => {
      if (input.turn === 1) {
        return {
          done: false,
          canFixDirectly: true,
          thought: "Read CHANGELOG.md first",
          toolCalls: [{ tool: "read_file" as const, path: "CHANGELOG.md" }],
        };
      }
      if (input.turn === 2) {
        return {
          done: true,
          canFixDirectly: true,
          thought: "Apply first attempt",
          toolCalls: [
            {
              tool: "apply_edits" as const,
              edits: [
                {
                  path: "CHANGELOG.md",
                  oldText: "2026-13-45",
                  newText: "2026-12-99",
                  description: "Bad date attempt",
                },
              ],
            },
          ],
          validationPreset: "build",
        };
      }
      // Turn 3 sees validation failure from turn 2 and self-corrects!
      expect(input.lastValidation?.ok).toBe(false);
      return {
        done: true,
        canFixDirectly: true,
        thought: "Fix date to 2026-12-22 after seeing validation stderr",
        toolCalls: [
          {
            tool: "apply_edits" as const,
            edits: [
              {
                path: "CHANGELOG.md",
                oldText: "2026-12-99",
                newText: "2026-12-22",
                description: "Correct release date",
              },
            ],
          },
        ],
        validationPreset: "build",
        summary: "Fixed invalid CHANGELOG.md date and verified build.",
      };
    });

    const result = await runIterativeFixLoop({
      repoRoot: repo,
      finding: baseFinding,
      triage: {
        findingId: baseFinding.findingId,
        verdict: "confirmed_issue",
        confidence: "high",
        owner: "sdk",
        evidence: "Invalid date",
        needsHumanEscalation: false,
      },
      stepProvider,
      maxTurns: 4,
      validationRunner,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe("validated");
    expect(result.turnsUsed).toBe(3);
    expect(readFileSync(path.join(repo, "CHANGELOG.md"), "utf8")).toContain("2026-12-22");
  });

  it("builds multi-owner workflow dispatch with allowlisted validation_preset and sdk_language", () => {
    const action = buildOwnerFixWorkflowAction(
      { ...baseFinding, repo: "Azure/azure-sdk-for-go" },
      {
        findingId: baseFinding.findingId,
        verdict: "confirmed_issue",
        confidence: "high",
        owner: "codegen",
        targetRepo: "Azure/typespec-azure",
        evidence: "Emitter bug",
        needsHumanEscalation: false,
      },
      {
        sdkLanguage: "go",
        codegenFixWorkflowRepo: "Azure/typespec-azure",
        fixMode: "iterative",
      },
    );
    expect(action.workflowRepo).toBe("Azure/typespec-azure");
    expect(action.workflowInputs?.sdk_language).toBe("go");
    expect(action.workflowInputs?.fix_mode).toBe("iterative");
    expect(action.workflowInputs?.validation_preset).toBe("build_and_test");
    expect(action.workflowInputs?.draft_only).toBe("true");
  });
});

describe("Cross-language (JS, Go, Python) & Phase 4 (Lifecycle, Resume, Metrics)", () => {
  it("supports Go and Python spec-approval labels and codegen issue prefixes", () => {
    expect(inferLanguageFromRepo("Azure/azure-sdk-for-go")).toBe("go");
    expect(inferLanguageFromRepo("Azure/azure-sdk-for-python")).toBe("python");
    expect(getLanguageProfile("go").codegenIssuePrefix).toBe("[typespec-go]");
    expect(getLanguageProfile("python").codegenIssuePrefix).toBe("[typespec-python]");

    const goCheck = evaluateSpecBreakingChangeApproval(
      {
        number: 99,
        url: "https://github.com/Azure/azure-rest-api-specs/pull/99",
        labels: ["BreakingChange-Go-Sdk", "BreakingChange-Go-Sdk-Approved"],
      },
      "Azure/azure-rest-api-specs",
      undefined,
      "go",
    );
    expect(goCheck.status).toBe("approved");
    expect(goCheck.severity).toBe("small_issue");

    const pyIssue = buildProposedToolingIssue(
      { ...baseFinding, repo: "Azure/azure-sdk-for-python" },
      {
        findingId: baseFinding.findingId,
        verdict: "confirmed_issue",
        confidence: "high",
        owner: "codegen",
        evidence: "Broken serializer",
        needsHumanEscalation: false,
      },
      "Azure/autorest.python#123",
    );
    expect(pyIssue.title.startsWith("[typespec-python]")).toBe(true);
  });

  it("classifies monitored issue conclusions and computes production metrics", () => {
    const record: MonitoredIssueRecord = {
      issueUrl: "https://github.com/Azure/azure-sdk-for-js/issues/41195",
      repo: "Azure/azure-sdk-for-js",
      issueNumber: 41195,
      owner: "tooling",
      sourcePrNumber: 41189,
      findingId: "review_comment:5008137223",
      reason: "Awaiting maintainer direction",
      lastCheckedAt: "2026-12-22T00:00:00Z",
      lastCommentCount: 1,
      issueState: "open",
      hasNewConclusion: true,
    };

    const approved = classifyIssueConclusion(
      record,
      [
        {
          author: "MaryGao",
          body: "Confirmed fix direction, please proceed and open a PR.",
          createdAt: "2026-12-22T02:00:00Z",
          url: "https://github.com/Azure/azure-sdk-for-js/issues/41195#issuecomment-1",
        },
      ],
      false,
    );
    expect(approved.kind).toBe("approved_to_fix");
    expect(approved.nextFindingStatus).toBe("ready_to_fix");
    expect(approved.prUpdateComment).toContain(AUTOFIX_COMMENT_MARKER);

    const closed = classifyIssueConclusion({ ...record, issueState: "closed" }, [], true);
    expect(closed.kind).toBe("resolved_fixed");
    expect(closed.nextFindingStatus).toBe("resolved");

    expect(
      deriveFindingLifecycleStatus({
        findingId: "f1",
        verdict: "no_issue",
        confidence: "high",
        owner: "none",
        evidence: "[Rule deterministic:clean-review-overview] Clean",
        needsHumanEscalation: false,
      }),
    ).toBe("resolved");

    const prStates: PrStateRecord[] = [
      {
        prNumber: 41191,
        headSha: "sha1",
        lastCheckedAt: "2026-12-22T00:00:00Z",
        processedFindingIds: ["f1", "f2"],
        findingHeadShas: { f1: "sha1", f2: "sha1" },
        findingStatuses: { f1: "resolved", f2: "escalated" },
        triageResults: {
          f1: {
            findingId: "f1",
            verdict: "no_issue",
            confidence: "high",
            owner: "none",
            evidence: "[Rule deterministic:clean-review-overview] Clean",
            needsHumanEscalation: false,
          },
          f2: {
            findingId: "f2",
            verdict: "confirmed_issue",
            confidence: "high",
            owner: "service_team",
            evidence: "Unapproved breaking change",
            needsHumanEscalation: true,
          },
        },
        fixResults: {},
      },
    ];
    const report = computeProductionMetrics(prStates, [record]);
    expect(report.totalFindingsProcessed).toBe(2);
    expect(report.deterministicRuleHits).toBe(1);
    expect(report.escalationRatePct).toBe(50);
    expect(report.missedFindingAuditSample).toHaveLength(1);
    expect(formatProductionMetrics(report)).toContain("Production Metrics & Audit Report");
  });

  it("executes allowlisted validation via injected runner cleanly", () => {
    const repo = makeTempDir();
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
    const res = runAllowlistedValidation(repo, "build", undefined, () => ({
      exitCode: 0,
      stdout: "built ok",
      stderr: "",
    }));
    expect(res.ok).toBe(true);
    expect(res.commandsRun).toEqual(["npm run build"]);
  });
});
