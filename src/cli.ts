import { loadConfig } from "./config.js";
import { createFoundryClient } from "./foundry.js";
import { GitHubClient } from "./github.js";
import { formatSummary, PrMonitorOrchestrator } from "./orchestrator.js";
import { FileStateStore } from "./state.js";

function printUsage(): void {
  console.log(`Usage:
  npm run dev -- setup-agents        Register Triage and Fix agents in Microsoft Foundry
  npm run dev -- pr <prNumber>       Collect and triage findings for a single PR
  npm run dev -- monitor --once      Run one sweep across open JS AutoPRs
  npm run dev -- monitor             Run the continuous long-running PR monitor`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return;
  }

  const config = loadConfig();
  const foundry = createFoundryClient(config);

  if (command === "setup-agents") {
    const registered = await foundry.setupAgents();
    for (const agent of registered) {
      console.log(`Registered Foundry agent: ${agent.name} (version ${agent.version})`);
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
