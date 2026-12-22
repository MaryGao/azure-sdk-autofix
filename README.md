# azure-sdk-autofix

Autonomous Azure SDK review, triage, and autofix workflow powered by **Microsoft Foundry** (starting with the JS management-plane SDK pilot for [Azure/azure-sdk-tools#17964](https://github.com/Azure/azure-sdk-tools/issues/17964)).

## Architecture

1. **Review Collector (`src/github.ts`)** — Polls open JS management-plane AutoPRs in `Azure/azure-sdk-for-js` (`azure-sdk-automation[bot]`, `Mgmt` label / `[AutoPR ...]` title), collects PR reviews, inline review comments, and review-relevant issue comments, and filters out CI status noise.
2. **State Store (`src/state.ts`)** — Tracks processed finding IDs and `headSha` per PR so restarts and repeated polls are idempotent. Swappable for Azure Table Storage or Cosmos DB when deployed.
3. **Foundry Triage Agent (`src/foundry.ts`, `prompts/triage-agent.md`) & Triage Follow-up (`src/triage/`)** — Classifies each finding (`confirmed_issue`, `false_positive`, `no_issue`, `undetermined`), positions the owning source (`owner`) and target repository (`targetRepo` / `fixTarget`), and directly executes non-PR follow-ups:
   - **Tooling (`owner: "tooling"`) & False positives:** Searches existing sub-issues of `Azure/azure-sdk-for-js#41193` to avoid duplicates; in preview mode (`POST_GITHUB_ACTIONS=false`) prints the exact matched or proposed sub-issue and PR reply text; with `--apply` / `POST_GITHUB_ACTIONS=true` creates & attaches a new sub-issue only if none matches, then replies on the PR linking that issue.
   - **Service team (`owner: "service_team"`):** Traces the AutoPR back to its originating `azure-rest-api-specs` PR (via PR link or commit SHA) and checks spec-level breaking-change approval labels (`small_issue` if approved, `major_blocker` if unapproved) before formatting the `@MaryGao` escalation comment.
4. **Foundry Fix Agent (`src/foundry.ts`, `prompts/fix-agent.md`) & Fix Execution (`src/fix/`, `.github/workflows/sdk-autofix-draft-pr.yml`)** — Invoked for confirmed, non-escalated findings whose owner is enabled in `ENABLED_FIX_OWNERS` (`sdk`, `spec`, `codegen`, `tooling`). For `codegen` (`Azure/typespec-azure#6492`) and `tooling` (`Azure/azure-sdk-for-js#41193`), Triage deduplicates/creates the tracking sub-issue first, then hands off to Fix Agent to analyze whether the issue can be fixed directly (`canFixDirectly`) and prepare a Draft PR. Fetches the target file at `headSha` (`src/fix/runner.ts`), analyzes root cause and produces structured `CodeEdit` patches, validates/applies them atomically (`src/fix/patcher.ts` via `npm run dev -- apply-fix`), and dispatches the isolated draft-PR workflow with `draft_only=true`, `auto_approve=false`, and `auto_merge=false`.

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

Then register the Triage and Fix agents in Microsoft Foundry:

```powershell
npm run dev -- setup-agents
```

### 4. Run the continuous long-running monitor

```bash
cp .env.example .env
# Fill in FOUNDRY_PROJECT_ENDPOINT and set DRY_RUN=false when ready
npm run dev -- monitor
```

## Deploying as a Long-Running Job

- **Azure Container Apps** (always-on worker running `npm start -- monitor`) or **Azure Container Apps Job / Azure Functions Timer Trigger** (`npm start -- monitor --once`).
- Replace `FileStateStore` in `src/state.ts` with Azure Table Storage or Cosmos DB backed by Managed Identity.
- Use `DefaultAzureCredential` (already wired in `src/foundry.ts`) to authenticate to Microsoft Foundry without static API keys.
