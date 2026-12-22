import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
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

      // With SDK + tooling enabled, only confirmed non-escalated tooling/sdk issues dispatch.
      const gate = shouldDispatchFix(expectedTriage, new Set(["sdk", "tooling"]));
      const shouldDispatch =
        testCase.expected.verdict === "confirmed_issue" &&
        !testCase.expected.needsHumanEscalation &&
        (testCase.expected.owner === "sdk" || testCase.expected.owner === "tooling");
      expect(gate.allowed).toBe(shouldDispatch);
    });
  }
});
