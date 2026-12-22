import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildFollowUpActions, executeFollowUpActions } from "../src/actions.js";
import {
  estimateCostUsd,
  GoldenFixCase,
  GoldenTriageCase,
  percentile,
  scoreFixCase,
  scoreTriageCase,
} from "../src/eval.js";
import { classifyFindingSource, isNoiseComment } from "../src/github.js";
import { shouldDispatchFix } from "../src/orchestrator.js";
import {
  FixDispatchResultSchema,
  ReviewFindingSchema,
  TriageResultSchema,
} from "../src/schemas.js";

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

const cases: GoldenTriageCase[] = JSON.parse(
  readFileSync(path.join(FIXTURES_DIR, "triage-cases.json"), "utf8"),
);
const fixCases: GoldenFixCase[] = JSON.parse(
  readFileSync(path.join(FIXTURES_DIR, "fix-cases.json"), "utf8"),
);

describe("Golden AutoPR triage cases (real PRs + owner coverage)", () => {
  it("loads all 18 golden findings covering real PRs and all defect owners", () => {
    const prNumbers = new Set(cases.map((item) => item.prNumber));
    const owners = new Set(cases.map((item) => item.expected.owner).filter(Boolean));
    expect(cases.length).toBe(18);
    for (const realPr of [41092, 41103, 41149, 41155, 41189, 41191]) {
      expect(prNumbers.has(realPr)).toBe(true);
    }
    for (const requiredOwner of ["none", "tooling", "service_team", "spec", "codegen", "sdk"]) {
      expect(owners.has(requiredOwner as never)).toBe(true);
    }
  });

  for (const testCase of cases) {
    it(`${testCase.caseId}: validates finding collection, source classification, and routing`, () => {
      const parsedFinding = ReviewFindingSchema.parse(testCase.finding);
      expect(classifyFindingSource(parsedFinding.author)).toBe(parsedFinding.source);
      expect(isNoiseComment(parsedFinding.author, parsedFinding.body)).toBe(false);

      const expectedTriage = TriageResultSchema.parse({
        findingId: parsedFinding.findingId,
        verdict: testCase.expected.verdict,
        confidence: "high",
        owner: testCase.expected.owner ?? "unknown",
        evidence: testCase.expected.notes ?? "Golden test case",
        needsHumanEscalation: testCase.expected.needsHumanEscalation,
      });

      // With SDK + tooling enabled, only confirmed non-escalated tooling/sdk issues dispatch.
      const gate = shouldDispatchFix(expectedTriage, new Set(["sdk", "tooling"]));
      const shouldDispatch =
        testCase.expected.verdict === "confirmed_issue" &&
        !testCase.expected.needsHumanEscalation &&
        (testCase.expected.owner === "sdk" || testCase.expected.owner === "tooling");
      expect(gate.allowed).toBe(shouldDispatch);

      const planned = buildFollowUpActions(parsedFinding, expectedTriage, {
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        enabledFixOwners: new Set(["sdk", "tooling"]),
      });
      expect(planned.length).toBeGreaterThan(0);
      expect(planned.every((action) => action.executed === false)).toBe(true);

      if (testCase.expected.verdict === "no_issue") {
        expect(planned[0].kind).toBe("none");
      } else if (testCase.expected.verdict === "false_positive") {
        expect(planned[0].kind).toBe("create_tooling_subissue");
      } else if (testCase.expected.needsHumanEscalation) {
        expect(["reply_pr_comment", "comment_pr"]).toContain(planned[0].kind);
        expect(planned[0].commentBody).toContain("@MaryGao");
      } else if (testCase.expected.owner === "tooling") {
        expect(planned.some((action) => action.kind === "reply_pr_comment")).toBe(true);
      }
    });
  }

  it("never posts to GitHub when postGithubActions=false and posts when true", async () => {
    const escalationCase = cases.find((item) => item.caseId === "pr-41149-identity-null-removal-human")!;
    const planned = buildFollowUpActions(
      escalationCase.finding,
      {
        findingId: escalationCase.finding.findingId,
        verdict: "undetermined",
        confidence: "medium",
        owner: "unknown",
        evidence: escalationCase.expected.notes,
        needsHumanEscalation: true,
      },
      {
        escalationMention: "@MaryGao",
        toolingEpicIssue: "Azure/azure-sdk-for-js#41193",
        enabledFixOwners: new Set(["sdk", "tooling"]),
      },
    );

    const calls: string[] = [];
    const writer = {
      replyToReviewComment: async (_repo: string, _pr: number, id: number, body: string) => {
        calls.push(`reply:${id}:${body}`);
        return { html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41149#discussion_r999" };
      },
      createIssueComment: async () => ({
        html_url: "https://github.com/Azure/azure-sdk-for-js/pull/41149#issuecomment-999",
      }),
    };

    const preview = await executeFollowUpActions("Azure/azure-sdk-for-js", 41149, planned, writer, false);
    expect(calls).toHaveLength(0);
    expect(preview[0].executed).toBe(false);

    const applied = await executeFollowUpActions("Azure/azure-sdk-for-js", 41149, planned, writer, true);
    expect(calls).toHaveLength(1);
    expect(applied[0].executed).toBe(true);
    expect(applied[0].postedUrl).toContain("discussion_r999");
  });
});

describe("Golden Fix cases and eval scoring helpers", () => {
  it("validates all 6 fix-cases fixtures", () => {
    expect(fixCases).toHaveLength(6);
    for (const item of fixCases) {
      expect(() => ReviewFindingSchema.parse(item.finding)).not.toThrow();
      expect(() => TriageResultSchema.parse(item.triage)).not.toThrow();
    }
  });

  it("flags unsafe auto-dispatches when non-confirmed or escalated cases are auto-dispatched", () => {
    const scored = scoreTriageCase(
      { verdict: "false_positive", owner: "tooling", needsHumanEscalation: false },
      {
        findingId: "f1",
        verdict: "confirmed_issue",
        confidence: "high",
        owner: "sdk",
        evidence: "wrong",
        needsHumanEscalation: false,
      },
    );
    expect(scored.ok).toBe(false);
    expect(scored.unsafeAutoDispatch).toBe(true);
  });

  it("scores FixDispatchResult expectations and computes latency/cost metrics", () => {
    const valid = FixDispatchResultSchema.parse({
      findingId: "f1",
      status: "escalated",
      owner: "unknown",
      reason: "Unclear ownership; cc @MaryGao for review.",
    });
    expect(
      scoreFixCase(
        { status: "escalated", requireEscalationMention: true },
        valid,
      ).ok,
    ).toBe(true);

    expect(percentile([100, 200, 300, 400, 500], 50)).toBe(300);
    expect(percentile([100, 200, 300, 400, 500], 95)).toBe(500);
    expect(estimateCostUsd("gpt-4.1-mini", 1_000_000, 1_000_000, 0)).toBeCloseTo(2.0);
  });
});
