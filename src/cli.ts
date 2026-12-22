import { readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { applyCodeEdits } from "./fix/patcher.js";
import { createFoundryClient } from "./foundry.js";
import { GitHubClient } from "./github.js";
import { formatSummary, PrMonitorOrchestrator } from "./orchestrator.js";
import { CodeEditSchema, DefectOwner, ReviewFinding, TriageVerdictSchema } from "./schemas.js";
import { FileStateStore } from "./state.js";

function printUsage(): void {
  console.log(`Usage:
  npm run dev -- setup-agents                                 Register Triage and Fix agents in Microsoft Foundry
  npm run dev -- eval                                         Evaluate live Foundry Triage Agent against golden test cases
  npm run dev -- pr <prNumber> [--apply]                      Collect, triage, and show action summary (--apply posts to GitHub)
  npm run dev -- monitor --once [--apply]                     Run one sweep across open JS AutoPRs
  npm run dev -- monitor [--apply]                            Run the continuous long-running PR monitor
  npm run dev -- apply-fix <editsJson> --repo-dir <dir> [--dry-run]  Atomically validate and apply structured Fix Agent edits`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return;
  }

  if (command === "apply-fix") {
    const editsFile = args[0];
    const repoDirIdx = args.indexOf("--repo-dir");
    const repoDir = repoDirIdx >= 0 ? args[repoDirIdx + 1] : undefined;
    const dryRun = args.includes("--dry-run");
    if (!editsFile || !repoDir) {
      throw new Error(
        "Usage: npm run dev -- apply-fix <editsJsonFile> --repo-dir <targetRepoDir> [--dry-run]",
      );
    }
    const raw = JSON.parse(readFileSync(path.resolve(editsFile), "utf8")) as unknown;
    const editsArray = Array.isArray(raw)
      ? raw
      : typeof raw === "object" && raw !== null && "edits" in raw
        ? (raw as { edits: unknown }).edits
        : undefined;
    if (!Array.isArray(editsArray)) {
      throw new Error("Expected a JSON array of CodeEdit objects or a FixDispatchResult with `edits`.");
    }
    const edits = editsArray.map((item) => CodeEditSchema.parse(item));
    const result = applyCodeEdits(path.resolve(repoDir), edits, { dryRun });
    console.log(
      `${result.dryRun ? "[DRY-RUN] Validated" : "Applied"} ${result.diffs.length} edit(s) across ${result.appliedFiles.length} file(s): ${result.appliedFiles.join(", ")}`,
    );
    return;
  }

  const config = loadConfig();
  if (args.includes("--apply")) {
    config.postGithubActions = true;
  }
  const foundry = createFoundryClient(config);

  if (command === "setup-agents") {
    const registered = await foundry.setupAgents();
    for (const agent of registered) {
      console.log(`Registered Foundry agent: ${agent.name} (version ${agent.version})`);
    }
    return;
  }

  if (command === "eval") {
    const fixturePath = path.resolve(process.cwd(), "test/fixtures/triage-cases.json");
    const cases = JSON.parse(readFileSync(fixturePath, "utf8")) as Array<{
      caseId: string;
      prNumber: number;
      prTitle: string;
      prUrl: string;
      headSha: string;
      finding: ReviewFinding;
      expected: {
        verdict: ReturnType<typeof TriageVerdictSchema.parse>;
        owner?: DefectOwner;
        needsHumanEscalation: boolean;
      };
    }>;

    let passed = 0;
    for (const item of cases) {
      const result = await foundry.triageFinding(item.finding, {
        pr: {
          number: item.prNumber,
          title: item.prTitle,
          url: item.prUrl,
          headSha: item.headSha,
          author: "azure-sdk-automation[bot]",
          labels: ["Mgmt"],
          body: "",
        },
        changedFiles: item.finding.path ? [item.finding.path] : [],
      });

      const verdictOk = result.verdict === item.expected.verdict;
      const ownerOk = item.expected.owner ? result.owner === item.expected.owner : true;
      const escalationOk = result.needsHumanEscalation === item.expected.needsHumanEscalation;
      const ok = verdictOk && ownerOk && escalationOk;
      if (ok) {
        passed++;
      }
      console.log(
        `${ok ? "PASS" : "FAIL"} ${item.caseId}: got (verdict=${result.verdict}, owner=${result.owner}, esc=${result.needsHumanEscalation}) | expected (verdict=${item.expected.verdict}, owner=${item.expected.owner ?? "*"}, esc=${item.expected.needsHumanEscalation})`,
      );
    }
    console.log(`\nLive Foundry eval score: ${passed}/${cases.length}`);
    if (passed < cases.length) {
      process.exitCode = 1;
    }
    return;
  }

  const github = new GitHubClient(config.githubToken);
  const state = new FileStateStore(config.stateFile);
  const orchestrator = new PrMonitorOrchestrator(config, github, foundry, state);

  if (command === "pr") {
    const prNumber = Number(args[0]);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error(`Expected a positive PR number, got "${args[0] ?? ""}".`);
    }
    const summary = await orchestrator.processPrByNumber(prNumber);
    console.log(formatSummary(summary));
    return;
  }

  if (command === "monitor") {
    if (args.includes("--once")) {
      const summaries = await orchestrator.runSweep();
      const issueUpdates = await orchestrator.checkMonitoredIssueUpdates();
      if (summaries.length === 0 && issueUpdates.length === 0) {
        console.log(`No open JS management-plane AutoPRs found in ${config.monitorRepo}.`);
        return;
      }
      for (const summary of summaries) {
        console.log(formatSummary(summary));
      }
      for (const update of issueUpdates) {
        console.log(
          `[MONITORED ISSUE UPDATE] ${update.record.issueUrl} (state=${update.record.issueState}, newComments=${update.newComments.length})`,
        );
      }
      return;
    }

    const controller = new AbortController();
    const stop = () => {
      console.log("Stopping monitor...");
      controller.abort();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    await orchestrator.runMonitorLoop(controller.signal);
    return;
  }

  printUsage();
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
