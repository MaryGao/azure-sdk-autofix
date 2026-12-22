import { readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import {
  formatEvalTable,
  GoldenTriageCase,
  runTriageEval,
} from "./eval.js";
import { applyCodeEdits } from "./fix/patcher.js";
import { createFoundryClient } from "./foundry.js";
import { GitHubClient } from "./github.js";
import { formatSummary, PrMonitorOrchestrator } from "./orchestrator.js";
import { CodeEditSchema } from "./schemas.js";
import { createStateStore } from "./state.js";

function printUsage(): void {
  console.log(`Usage:
  npm run dev -- setup-agents                                        Register Triage and Fix agents in Microsoft Foundry
  npm run dev -- eval [--models m1,m2] [--runs N]                    Evaluate live Foundry Triage agent against golden cases
  npm run dev -- pr <prNumber> [--apply]                             Collect, triage, and show action summary (--apply posts to GitHub)
  npm run dev -- monitor --once [--apply]                            Run one sweep across open JS AutoPRs
  npm run dev -- monitor [--apply]                                   Run the continuous long-running PR monitor
  npm run dev -- apply-fix <editsJson> --repo-dir <dir> [--dry-run]  Atomically validate and apply structured Fix Agent edits`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && index + 1 < args.length) {
    return args[index + 1];
  }
  const prefix = `${flag}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : undefined;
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
      console.log(
        `Registered Foundry agent: ${agent.name} (version ${agent.version}, model ${agent.model})`,
      );
    }
    return;
  }

  if (command === "eval") {
    const runsRaw = getFlagValue(args, "--runs");
    const runs = runsRaw ? Number(runsRaw) : 1;
    if (!Number.isInteger(runs) || runs <= 0) {
      throw new Error(`Expected positive integer for --runs, got "${runsRaw}".`);
    }
    const modelsRaw = getFlagValue(args, "--models") ?? getFlagValue(args, "--model");
    const models = modelsRaw
      ? modelsRaw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : [config.foundryTriageModelDeployment];

    const fixturePath = path.resolve(process.cwd(), "test/fixtures/triage-cases.json");
    const cases = JSON.parse(readFileSync(fixturePath, "utf8")) as GoldenTriageCase[];
    const summaries = await runTriageEval(
      foundry,
      cases,
      models,
      runs,
      config.foundryTriageAgentName,
    );
    console.log("\n" + formatEvalTable(summaries));
    if (summaries.some((s) => s.passedCalls < s.totalCalls)) {
      process.exitCode = 1;
    }
    return;
  }

  const github = new GitHubClient(config.githubToken);
  const state = createStateStore(config);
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
