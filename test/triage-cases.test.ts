import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildFollowUpActions, executeFollowUpActions } from "../src/triage/actions.js";
import { classifyFindingSource, isNoiseComment } from "../src/github.js";
import { shouldDispatchFix } from "../src/orchestrator.js";
import {
  DefectOwner,
  ReviewFinding,
  ReviewFindingSchema,
  TriageResultSchema,
} from "../src/schemas.js";

interface GoldenTriageCase {
  caseId: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  finding: ReviewFinding;
  expected: {
    verdict: "confirmed_issue" | "false_positive" | "no_issue" | "undetermined";
    owner?: DefectOwner;
    needsHumanEscalation: boolean;
    linkedIssues?: string[];
    notes: string;
  };
}

const FIXTURES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "triage-cases.json",
);

const cases: GoldenTriageCase[] = JSON.parse(readFileSync(FIXTURES_PATH, "utf8"));

describe("Golden AutoPR triage cases (#41191, #41189, #41155, #41149, #41103, #41092)", () => {
  it("loads all 10 golden findings across 6 real JS AutoPRs", () => {
    const prNumbers = new Set(cases.map((item) => item.prNumber));
    expect(cases.length).toBe(10);
    expect([...prNumbers].sort((a, b) => a - b)).toEqual([41092, 41103, 41149, 41155, 41189, 41191]);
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
        evidence: testCase.expected.notes,
        needsHumanEscalation: testCase.expected.needsHumanEscalation,
      });

      // With SDK + tooling enabled, confirmed non-escalated sdk/tooling issues dispatch to Fix Agent
      // (after triage tracks tooling issues under #41193 and replies on the PR).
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
