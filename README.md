# azure-sdk-autofix

Autonomous Azure SDK review, triage, and autofix workflow powered by **Microsoft Foundry** (starting with the JS management-plane SDK pilot for [Azure/azure-sdk-tools#17964](https://github.com/Azure/azure-sdk-tools/issues/17964)).

## Architecture

1. **Review Collector (`src/github.ts`)** — Paginates open JS management-plane AutoPRs in `Azure/azure-sdk-for-js` (`azure-sdk-automation[bot]`, `Mgmt` label / `[AutoPR ...]` title) with rate-limit/transient-error retry and backoff, collects PR reviews, inline review comments, and review-relevant issue comments, filters CI noise, and deduplicates automated top-level review summaries (Copilot / `mgmt-reviewer`) when inline comments exist for the same review while keeping standalone overview-only reviews.
2. **State Store (`src/state.ts`)** — Tracks processed finding IDs and per-finding `headSha` so unchanged commits are idempotent while `confirmed_issue` and `undetermined` findings are re-triaged when `headSha` changes. Supports `FileStateStore` (`STATE_STORE=file`, local default) and `AzureTableStateStore` (`STATE_STORE=azure-table`, Entra ID / Managed Identity via `DefaultAzureCredential`).
3. **Foundry Triage Agent (`src/foundry.ts`, `prompts/triage-agent.md`)** — Classifies each finding as `confirmed_issue`, `false_positive`, `no_issue`, or `undetermined`, identifies the owning source (`spec`, `codegen`, `sdk`, `tooling`, `service_team`, `none`, `unknown`), and returns a strict JSON `TriageResult`.
4. **Foundry Fix Agent & Preview-First Action Summary (`src/foundry.ts`, `src/actions.ts`, `prompts/fix-agent.md`)** — Only dispatches for `confirmed_issue` findings whose owner is in `ENABLED_FIX_OWNERS` and that do not require human escalation. Prints a preview-first Action Summary on every run (`POST_GITHUB_ACTIONS=false` by default; pass `--apply` or `POST_GITHUB_ACTIONS=true` to post to GitHub).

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

### 4. Benchmark candidate Triage models against golden cases

```powershell
npm run dev -- eval --models gpt-4.1,gpt-4.1-mini,gpt-5-mini,gpt-5.4-mini --runs 3
```

### 5. Run the continuous long-running monitor

```bash
cp .env.example .env
# Fill in FOUNDRY_PROJECT_ENDPOINT and set DRY_RUN=false when ready
npm run dev -- monitor
```

## Deploying as a Long-Running Job

1. **Build the container image** using `Dockerfile`:
   ```bash
   docker build -t <acr>.azurecr.io/azure-sdk-autofix:latest .
   docker push <acr>.azurecr.io/azure-sdk-autofix:latest
   ```
2. **Deploy the Azure Container Apps Scheduled Job + Azure Table Storage** (`infra/monitor.bicep`):
   ```bash
   az deployment group create \
     --resource-group rg-azure-sdk-autofix \
     --template-file infra/monitor.bicep \
     --parameters containerImage=<acr>.azurecr.io/azure-sdk-autofix:latest \
                  foundryProjectEndpoint=<foundry-endpoint> \
                  foundryAccountName=<foundry-account-name> \
                  githubToken=<github-token>
   ```
   - Uses `STATE_STORE=azure-table` with `allowSharedKeyAccess: false` and Managed Identity RBAC (`Storage Table Data Contributor` + `Azure AI User`).
   - Runs `node dist/cli.js monitor --once` on a 5-minute cron schedule with `POST_GITHUB_ACTIONS=false` by default (preview-first Action Summary in Log Analytics).
   - For an always-on worker instead of a scheduled job, run the same image with its default `CMD ["node", "dist/cli.js", "monitor"]`.
