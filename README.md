# azure-sdk-autofix

Autonomous Azure SDK review, triage, and autofix workflow powered by **Microsoft Foundry** — built on a shared cross-language engine for **JavaScript/TypeScript (`Azure/azure-sdk-for-js`)**, **Go (`Azure/azure-sdk-for-go`)**, and **Python (`Azure/azure-sdk-for-python`)** management-plane SDK AutoPRs ([Azure/azure-sdk-tools#17964](https://github.com/Azure/azure-sdk-tools/issues/17964), [Azure/azure-sdk-tools#17965](https://github.com/Azure/azure-sdk-tools/issues/17965)).

## Current Status

| Area | Status | Notes |
| --- | --- | --- |
| **Core Monitor & State Store** | ✅ Implemented & verified | Idempotent per-finding tracking, explicit `FindingLifecycleStatus`, `FileStateStore` & `AzureTableStateStore`. |
| **Cross-Language Support (`js`, `go`, `python`)** | ✅ Implemented & verified | Language profiles in [`src/languages.ts`](./src/languages.ts) cover manifests, spec breaking-change labels, codegen prefixes, and validation commands. |
| **Deterministic Triage Pre-Filter** | ✅ Implemented & verified | Fast policy rules ([`src/triage/rules.ts`](./src/triage/rules.ts)) handle clean LGTM/overviews, beta-to-beta same preview `api-version`, and generated `*Context.ts` scopes before calling Foundry. |
| **Tool-Enriched Triage & Hybrid Dedup** | ✅ Implemented & verified | Read-only enrichment ([`src/triage/tools.ts`](./src/triage/tools.ts)) supplies diff hunks, PR thread replies, package manifest/`CHANGELOG.md`, and spec PR approval status; top-5 + LLM judge dedup in [`src/triage/tooling.ts`](./src/triage/tooling.ts). |
| **Iterative Fix Loop & Allowlisted Validation** | ✅ Implemented & verified | Bounded in-runner Fix Agent loop ([`src/fix/agent-loop.ts`](./src/fix/agent-loop.ts)) + strict validation allowlist ([`src/fix/validation.ts`](./src/fix/validation.ts)) with no raw shell execution from LLM output. |
| **Monitored Issue Resume & Metrics CLI** | ✅ Implemented & verified | Classifies maintainer conclusions on tracked issues ([`src/fix/monitor.ts`](./src/fix/monitor.ts)) and reports KPIs + missed-finding audit samples via `npm run dev -- metrics`. |
| **Cloud Deployment & GitHub App Auth** | ⏳ Pending (local-only right now) | Code and Bicep templates are ready; not deployed to Azure Container Apps yet. Preview-first (`POST_GITHUB_ACTIONS=false`) remains the default. |

**Hard Safety Invariants (enforced in code and GitHub Actions):**
- **Draft PRs only:** `draft_only=true`, `auto_approve=false`, `auto_merge=false` — never autonomously approves or merges any PR.
- **Preview-first by default:** `POST_GITHUB_ACTIONS=false` prints planned actions without writing to GitHub unless `--apply` or `POST_GITHUB_ACTIONS=true` is explicitly set.
- **Allowlisted validation only:** Validation commands are mapped strictly to preset commands (`build`, `test`, `build_and_test`, `lint`, `changelog_check`), never raw shell from LLM output.

## Architecture

```mermaid
flowchart TD
  A["PR Review Collector<br/>(src/github.ts)"] --> B["Deterministic Pre-Filter<br/>(src/triage/rules.ts)"]
  B -->|Known LGTM / FP rule hit| E["Follow-up & Routing<br/>(src/triage/actions.ts)"]
  B -->|Needs judgment| C["Read-Only Context Enrichment<br/>(diff hunk, thread, pkg, spec PR)"]
  C --> D["Foundry Triage Agent<br/>(src/foundry.ts)"]
  D --> E
  E -->|tooling / codegen / FP| F["Hybrid Sub-Issue Dedup<br/>(src/triage/tooling.ts)"]
  E -->|service_team| G["Spec Breaking-Change Check<br/>(src/triage/spec-approval.ts)"]
  E -->|confirmed fixable| H["Draft-PR Fix Workflow / Iterative Loop<br/>(src/fix/agent-loop.ts + validation.ts)"]
  F -->|awaiting_conclusion| I["Monitored Issue Resume<br/>(src/fix/monitor.ts)"]
  I --> J["Lifecycle State Store & Metrics<br/>(src/state.ts + src/metrics.ts)"]
  H --> J
  G --> J
```

### Cross-Language Profiles (`src/languages.ts`)

| Language | `SDK_LANGUAGE` | Default Repo | Manifest | Spec Approval Labels | Codegen Prefix | Allowlisted Validation |
| --- | --- | --- | --- | --- | --- | --- |
| **JS / TS** | `js` (default) | `Azure/azure-sdk-for-js` | `package.json` | `BreakingChange-JavaScript-Sdk-Approved` | `[typespec-ts]` | `pnpm`/`npm` `run build`, `test:node`/`test`, `lint` |
| **Go** | `go` | `Azure/azure-sdk-for-go` | `go.mod` | `BreakingChange-Go-Sdk-Approved` | `[typespec-go]` | `go build ./...`, `go test ./...`, `go vet ./...` |
| **Python** | `python` | `Azure/azure-sdk-for-python` | `pyproject.toml` / `setup.py` | `BreakingChange-Python-Sdk-Approved` | `[typespec-python]` | `python -m compileall -q .`, `pytest`, `ruff check .` |

### Core Modules

1. **Cross-Language Profiles (`src/languages.ts`)** — Encapsulates AutoPR detection, package path inference (`sdk/<svc>/<pkg>` and Go's `sdk/resourcemanager/<svc>/<pkg>`), manifest parsing, language-specific spec approval labels, codegen prefixes, and validation toolchains.
2. **Review Collector (`src/github.ts`)** — Paginates open management-plane AutoPRs with retry/backoff, collects PR reviews, inline review comments, diff patches, and issue comments, filters CI & self-reply noise (`<!-- azure-sdk-autofix -->`), and deduplicates automated top-level summaries.
3. **Lifecycle State Store (`src/state.ts`, `src/schemas.ts`)** — Tracks processed finding IDs, per-finding `headSha`, explicit `FindingLifecycleStatus` (`new`, `triaged`, `awaiting_conclusion`, `ready_to_fix`, `fixing`, `draft_pr_open`, `resolved`, `escalated`, `skipped`), and monitored issues (`FileStateStore` locally or `AzureTableStateStore` in Azure).
4. **Deterministic Pre-Filter + Tool-Enriched Triage (`src/triage/rules.ts`, `src/triage/tools.ts`, `src/triage/tooling.ts`, `src/triage/spec-approval.ts`)**:
   - Runs 100% deterministic policy rules before calling Foundry.
   - Enriches Triage with live diff hunks, PR comment thread replies, package manifest + `CHANGELOG.md` excerpts, and originating `azure-rest-api-specs` PR approval labels.
   - Deduplicates tracking sub-issues with deterministic rules + top-5 candidate ranking + optional Foundry equivalence judge.
5. **Iterative Fix Agent & Allowlisted Validation (`src/fix/agent-loop.ts`, `src/fix/validation.ts`, `src/fix/patcher.ts`, `.github/workflows/sdk-autofix-draft-pr.yml`)**:
   - Supports atomic single-shot patching (`apply-fix`) and a bounded **in-runner iterative Fix Agent loop** (`run-fix-agent`: `read_file` → `search_code` → `apply_edits` → allowlisted `run_validation` → retry on error).
   - Dispatches isolated Draft PR workflows per owner (`sdk`, `tooling`, `codegen`, `spec`) with hard-enforced safety invariants.
6. **Monitored Issue Resume & Production Metrics (`src/fix/monitor.ts`, `src/metrics.ts`)** — Classifies maintainer conclusions on tracked issues (`resolved_fixed`, `approved_to_fix`, `wont_fix`, `still_discussing`), updates finding lifecycle status, posts marker-tagged PR updates, and outputs KPI + weekly missed-finding audit reports via `metrics`.

## Quick Start

```bash
npm install
npm test
npm run typecheck
```

### 1. Replay a single real PR in dry-run mode (no Foundry credentials required)

Uses `GITHUB_TOKEN` if set, or falls back to your local `gh auth token`:

```bash
DRY_RUN=true npm run dev -- pr 41191
```

### 2. Run a single monitor sweep across JS, Go, or Python AutoPRs

```bash
DRY_RUN=true npm run dev -- monitor --once
DRY_RUN=true SDK_LANGUAGE=go npm run dev -- monitor --once
DRY_RUN=true SDK_LANGUAGE=python npm run dev -- monitor --once
```

### 3. View production metrics & weekly missed-finding audit sample

```bash
npm run dev -- metrics
```

### 4. Validate patches or run the bounded Fix Agent loop locally

```bash
npm run dev -- apply-fix edits.json --repo-dir ../azure-sdk-for-js --dry-run
npm run dev -- run-validation --preset build_and_test --repo-dir ../azure-sdk-for-js --package-path sdk/maps/arm-maps --language js
npm run dev -- run-fix-agent --repo-dir ../azure-sdk-for-js --finding-json finding.json --triage-json triage.json --max-turns 5 --dry-run
```

### 5. Provision Microsoft Foundry (if you don't have one yet)

Requires [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli-windows) (`az login`):

```powershell
.\infra\provision.ps1 -ResourceGroup rg-azure-sdk-autofix -Location eastus2 -WriteEnv
```

This deploys a Microsoft Foundry account (`AIServices`, `disableLocalAuth: true`), project, `gpt-4.1` model deployment, grants your signed-in user the `Azure AI User` role, and writes `FOUNDRY_PROJECT_ENDPOINT` + `DRY_RUN=false` to `.env`.

Then register the Triage (`FOUNDRY_TRIAGE_MODEL_DEPLOYMENT`, default `gpt-4.1`) and Fix (`FOUNDRY_FIX_MODEL_DEPLOYMENT`, default `gpt-5.3-codex`) agents in Microsoft Foundry:

```powershell
npm run dev -- setup-agents
```

### 6. Benchmark candidate Triage models against golden cases

```powershell
npm run dev -- eval --models gpt-4.1,gpt-4.1-mini,gpt-5-mini,gpt-5.4-mini --runs 3
```

### 7. Run the continuous long-running monitor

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
