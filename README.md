# azure-sdk-autofix

Autonomous Azure SDK review, triage, and autofix workflow powered by **Microsoft Foundry** (starting with the JS management-plane SDK pilot for [Azure/azure-sdk-tools#17964](https://github.com/Azure/azure-sdk-tools/issues/17964)).

## Architecture

1. **Review Collector (`src/github.ts`)** — Polls open JS management-plane AutoPRs in `Azure/azure-sdk-for-js` (`azure-sdk-automation[bot]`, `Mgmt` label / `[AutoPR ...]` title), collects PR reviews, inline review comments, and review-relevant issue comments, and filters out CI status noise.
2. **State Store (`src/state.ts`)** — Tracks processed finding IDs and `headSha` per PR so restarts and repeated polls are idempotent. Swappable for Azure Table Storage or Cosmos DB when deployed.
3. **Foundry Triage Agent (`src/foundry.ts`, `prompts/triage-agent.md`)** — Classifies each finding as `confirmed_issue`, `false_positive`, or `undetermined`, identifies the owning source (`spec`, `codegen`, `sdk`, `tooling`, `unknown`), and returns a strict JSON `TriageResult`.
4. **Foundry Fix Agent (`src/foundry.ts`, `prompts/fix-agent.md`)** — Only invoked for `confirmed_issue` findings whose owner is in `ENABLED_FIX_OWNERS` and that do not require human escalation. Draft-PR boundary only (no autonomous approval or merge).

## Quick Start

```bash
npm install
npm test
```

### 1. Replay a single real PR in dry-run mode (no Foundry credentials required)

Uses `GITHUB_TOKEN` if set, or falls back to your local `gh auth token`:

```bash
DRY_RUN=true npm run dev -- pr 41191
```

### 2. Run a single monitor sweep across open JS AutoPRs

```bash
DRY_RUN=true npm run dev -- monitor --once
```

### 3. Provision Microsoft Foundry (if you don't have one yet)

Requires [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli-windows) (`az login`):

```powershell
.\infra\provision.ps1 -ResourceGroup rg-azure-sdk-autofix -Location eastus2 -WriteEnv
```

This deploys a Microsoft Foundry account (`AIServices`, `disableLocalAuth: true`), project, `gpt-4.1` model deployment, grants your signed-in user the `Azure AI User` role, and writes `FOUNDRY_PROJECT_ENDPOINT` + `DRY_RUN=false` to `.env`.

Then register the Triage (`FOUNDRY_TRIAGE_MODEL_DEPLOYMENT`, default `gpt-4.1`) and Fix (`FOUNDRY_FIX_MODEL_DEPLOYMENT`, default `gpt-5.3-codex`) agents in Microsoft Foundry:

```powershell
npm run dev -- setup-agents
```

### 4. Benchmark candidate models against golden cases

```powershell
npm run dev -- eval --models gpt-4.1,gpt-4.1-mini,gpt-5-mini,gpt-5.4-mini --runs 3
npm run dev -- eval --fix --models gpt-4.1,gpt-5.3-codex,gpt-5.4 --runs 2
```

### 5. Run the continuous long-running monitor

```bash
cp .env.example .env
# Fill in FOUNDRY_PROJECT_ENDPOINT and set DRY_RUN=false when ready
npm run dev -- monitor
```

## Deploying as a Long-Running Job

- **Azure Container Apps** (always-on worker running `npm start -- monitor`) or **Azure Container Apps Job / Azure Functions Timer Trigger** (`npm start -- monitor --once`).
- Replace `FileStateStore` in `src/state.ts` with Azure Table Storage or Cosmos DB backed by Managed Identity.
- Use `DefaultAzureCredential` (already wired in `src/foundry.ts`) to authenticate to Microsoft Foundry without static API keys.
