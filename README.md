# azure-sdk-autofix

Autonomous Azure SDK review, triage, and autofix workflow powered by **Microsoft Foundry** — designed with a shared cross-language engine for **JavaScript/TypeScript (`Azure/azure-sdk-for-js`)**, **Go (`Azure/azure-sdk-for-go`)**, and **Python (`Azure/azure-sdk-for-python`)** management-plane SDK AutoPRs ([Azure/azure-sdk-tools#17964](https://github.com/Azure/azure-sdk-tools/issues/17964)).

## Architecture

1. **Cross-Language Profiles (`src/languages.ts`)** — First-class profiles for `js`, `go`, and `python` (`SDK_LANGUAGE=js|go|python`, or auto-inferred from `MONITOR_REPO`), encapsulating AutoPR detection, language-specific `azure-rest-api-specs` breaking-change approval labels, package manifest resolution (`package.json` / `go.mod` / `pyproject.toml`), codegen issue prefixes (`[typespec-ts]`, `[typespec-go]`, `[typespec-python]`), and allowlisted validation commands.
2. **Review Collector (`src/github.ts`)** — Paginates open management-plane AutoPRs with rate-limit/transient-error retry and backoff, collects PR reviews, inline review comments, diff patches, and review-relevant issue comments, filters CI & self-reply noise, and deduplicates automated top-level summaries.
3. **Lifecycle State Store (`src/state.ts`)** — Tracks processed finding IDs, per-finding `headSha`, explicit `FindingLifecycleStatus` (`triaged`, `awaiting_conclusion`, `ready_to_fix`, `fixing`, `draft_pr_open`, `resolved`, `escalated`, `skipped`), and monitored issues. Supports `FileStateStore` (`STATE_STORE=file`) and `AzureTableStateStore` (`STATE_STORE=azure-table`).
4. **Deterministic Pre-Filter + Tool-Enriched Triage (`src/triage/rules.ts`, `src/triage/tools.ts`, `src/triage/tooling.ts`, `src/triage/spec-approval.ts`)**:
   - **Deterministic rules first (`src/triage/rules.ts`):** Handles 100% known policy cases (clean LGTM/overview summaries, beta-to-beta same preview `api-version`, generated `*Context.ts` `credentials.scopes`) before calling Foundry.
   - **Read-only Triage enrichment (`src/triage/tools.ts`):** Supplies live diff hunks, review thread replies, package manifest + `CHANGELOG.md` excerpts, and originating spec PR approval status to the Triage Agent.
   - **Hybrid sub-issue deduplication (`src/triage/tooling.ts`):** Combines deterministic matching + top-5 candidate ranking + optional Foundry equivalence judge to prevent duplicate sub-issues.
5. **Iterative Fix Agent & Allowlisted Validation (`src/fix/agent-loop.ts`, `src/fix/validation.ts`, `src/fix/patcher.ts`, `.github/workflows/sdk-autofix-draft-pr.yml`)**:
   - Supports both direct atomic patch mode (`apply-fix`) and a bounded **in-runner iterative Fix Agent loop** (`run-fix-agent`: `read_file` → `search_code` → `apply_edits` → allowlisted `run_validation` → retry up to N turns).
   - **Strict validation allowlist (`src/fix/validation.ts`):** Never executes raw shell commands from LLM output; maps all validation requests to safe presets (`build`, `test`, `build_and_test`, `lint`, `changelog_check`) per language (`pnpm`/`npm`, `go build/test/vet`, `python -m compileall`/`pytest`/`ruff`).
   - **Multi-owner Draft PR dispatch:** Supports `sdk`, `tooling`, `codegen`, and `spec` with hard-enforced `draft_only=true`, `auto_approve=false`, `auto_merge=false`.
6. **Monitored Issue Conclusion Resume & Metrics (`src/fix/monitor.ts`, `src/metrics.ts`)** — Classifies new maintainer conclusions on tracked issues (`resolved_fixed`, `approved_to_fix`, `wont_fix`, `still_discussing`), updates finding lifecycle status, posts marker-tagged updates back to the AutoPR, and exposes `npm run dev -- metrics` for production KPIs and weekly missed-finding audits.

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
