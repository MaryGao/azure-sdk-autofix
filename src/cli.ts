import { readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import {
  formatEvalTable,
  GoldenFixCase,
  GoldenTriageCase,
  runFixEval,
  runTriageEval,
} from "./eval.js";
import { createFoundryClient } from "./foundry.js";
import { GitHubClient } from "./github.js";
import { formatSummary, PrMonitorOrchestrator } from "./orchestrator.js";
import { FileStateStore } from "./state.js";

function printUsage(): void {
  console.log(`Usage:
  npm run dev -- setup-agents                                  Register Triage and Fix agents in Microsoft Foundry
  npm run dev -- eval [--fix] [--models m1,m2] [--runs N]      Evaluate live Foundry agent(s) against golden cases
  npm run dev -- pr <prNumber> [--apply]                       Collect, triage, and show action summary (--apply posts to GitHub)
  npm run dev -- monitor --once [--apply]                      Run one sweep across open JS AutoPRs
  npm run dev -- monitor [--apply]                             Run the continuous long-running PR monitor`);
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
    const isFix = args.includes("--fix");
    const runsRaw = getFlagValue(args, "--runs");
    const runs = runsRaw ? Number(runsRaw) : 1;
    if (!Number.isInteger(runs) || runs <= 0) {
      throw new Error(`Expected positive integer for --runs, got "${runsRaw}".`);
    }
    const modelsRaw = getFlagValue(args, "--models") ?? getFlagValue(args, "--model");
    const defaultModel = isFix
      ? config.foundryFixModelDeployment
      : config.foundryTriageModelDeployment;
    const models = modelsRaw
      ? modelsRaw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : [defaultModel];

    if (isFix) {
      const fixturePath = path.resolve(process.cwd(), "test/fixtures/fix-cases.json");
      const cases = JSON.parse(readFileSync(fixturePath, "utf8")) as GoldenFixCase[];
      const summaries = await runFixEval(
        foundry,
        cases,
        models,
        runs,
        config.foundryFixAgentName,
      );
      console.log("\n" + formatEvalTable(summaries, "fix"));
      if (summaries.some((s) => s.passedCalls < s.totalCalls)) {
        process.exitCode = 1;
      }
      return;
    }

    const fixturePath = path.resolve(process.cwd(), "test/fixtures/triage-cases.json");
    const cases = JSON.parse(readFileSync(fixturePath, "utf8")) as GoldenTriageCase[];
    const summaries = await runTriageEval(
      foundry,
      cases,
      models,
      runs,
      config.foundryTriageAgentName,
    );
    console.log("\n" + formatEvalTable(summaries, "triage"));
    if (summaries.some((s) => s.passedCalls < s.totalCalls)) {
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
      if (summaries.length === 0) {
        console.log(`No open JS management-plane AutoPRs found in ${config.monitorRepo}.`);
        return;
      }
      for (const summary of summaries) {
        console.log(formatSummary(summary));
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
