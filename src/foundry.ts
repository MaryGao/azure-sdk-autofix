import { DefaultAzureCredential } from "@azure/identity";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppConfig } from "./config.js";
import { PullRequestContext } from "./github.js";
import {
  FixDispatchResult,
  FixDispatchResultSchema,
  ReviewFinding,
  TriageResult,
  TriageResultSchema,
} from "./schemas.js";

export interface FoundryAgentClient {
  setupAgents(): Promise<Array<{ name: string; version: string }>>;
  triageFinding(finding: ReviewFinding, context: PullRequestContext): Promise<TriageResult>;
  dispatchFix(
    finding: ReviewFinding,
    triage: TriageResult,
    context: PullRequestContext,
  ): Promise<FixDispatchResult>;
}

const PROMPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts");

function loadPrompt(fileName: string): string {
  return readFileSync(path.join(PROMPTS_DIR, fileName), "utf8");
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate);
}

export class DryRunFoundryAgentClient implements FoundryAgentClient {
  async setupAgents(): Promise<Array<{ name: string; version: string }>> {
    return [
      { name: "dry-run-triage", version: "0" },
      { name: "dry-run-fix", version: "0" },
    ];
  }

  async triageFinding(finding: ReviewFinding): Promise<TriageResult> {
    return TriageResultSchema.parse({
      findingId: finding.findingId,
      verdict: "undetermined",
      confidence: "low",
      owner: "unknown",
      evidence: `Dry-run triage placeholder for ${finding.source} ${finding.kind} by ${finding.author}.`,
      needsHumanEscalation: true,
      escalationReason: "DRY_RUN=true; live Microsoft Foundry triage agent was not invoked.",
    });
  }

  async dispatchFix(finding: ReviewFinding, triage: TriageResult): Promise<FixDispatchResult> {
    return FixDispatchResultSchema.parse({
      findingId: finding.findingId,
      status: "dry_run",
      owner: triage.owner,
      reason: `Dry-run fix dispatch skipped for owner=${triage.owner}.`,
    });
  }
}

export class LiveFoundryAgentClient implements FoundryAgentClient {
  private readonly credential = new DefaultAzureCredential();
  private readonly triagePrompt = loadPrompt("triage-agent.md");
  private readonly fixPrompt = loadPrompt("fix-agent.md");

  constructor(private readonly config: AppConfig) {}

  private async getAuthHeaders(): Promise<Record<string, string>> {
    if (this.config.foundryApiKey) {
      return { "api-key": this.config.foundryApiKey };
    }
    const token = await this.credential.getToken("https://ai.azure.com/.default");
    if (!token?.token) {
      throw new Error("Failed to acquire Entra ID token for Microsoft Foundry.");
    }
    return { Authorization: `Bearer ${token.token}` };
  }

  private async createAgentVersion(
    agentName: string,
    description: string,
    instructions: string,
  ): Promise<{ name: string; version: string }> {
    const endpoint = this.config.foundryProjectEndpoint.replace(/\/+$/, "");
    const url = `${endpoint}/agents/${encodeURIComponent(agentName)}/versions?api-version=${encodeURIComponent(this.config.foundryApiVersion)}`;
    const authHeaders = await this.getAuthHeaders();

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({
        description,
        definition: {
          kind: "prompt",
          model: this.config.foundryModelDeployment,
          instructions,
        },
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to register Foundry agent "${agentName}" (${response.status}): ${text}`);
    }

    const body = (await response.json()) as { name?: string; version?: string };
    return {
      name: body.name ?? agentName,
      version: String(body.version ?? "1"),
    };
  }

  async setupAgents(): Promise<Array<{ name: string; version: string }>> {
    const triage = await this.createAgentVersion(
      this.config.foundryTriageAgentName,
      "Triages Azure SDK AutoPR review comments into structured verdicts and owning sources.",
      this.triagePrompt,
    );
    const fix = await this.createAgentVersion(
      this.config.foundryFixAgentName,
      "Prepares bounded draft fix plans for confirmed Azure SDK AutoPR findings.",
      this.fixPrompt,
    );
    return [triage, fix];
  }

  private async invokeAgent(agentName: string, payload: unknown): Promise<unknown> {
    const endpoint = this.config.foundryProjectEndpoint.replace(/\/+$/, "");
    const url = `${endpoint}/openai/responses?api-version=${encodeURIComponent(this.config.foundryApiVersion)}`;
    const authHeaders = await this.getAuthHeaders();

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({
        agent: {
          name: agentName,
          type: "agent_reference",
        },
        input: JSON.stringify(payload, null, 2),
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Foundry agent "${agentName}" call failed (${response.status}): ${text}`);
    }

    const body = (await response.json()) as {
      output_text?: string;
      output?: Array<{ content?: Array<{ text?: string }> }>;
    };

    const outputText =
      body.output_text ??
      body.output
        ?.flatMap((item) => item.content ?? [])
        .map((part) => part.text ?? "")
        .join("\n")
        .trim();

    if (!outputText) {
      throw new Error(`Foundry agent "${agentName}" returned an empty response.`);
    }

    return extractJsonObject(outputText);
  }

  async triageFinding(finding: ReviewFinding, context: PullRequestContext): Promise<TriageResult> {
    const raw = await this.invokeAgent(this.config.foundryTriageAgentName, {
      finding,
      prContext: {
        number: context.pr.number,
        title: context.pr.title,
        url: context.pr.url,
        labels: context.pr.labels,
        changedFiles: context.changedFiles.slice(0, 50),
        prBody: context.pr.body.slice(0, 4000),
      },
    });
    return TriageResultSchema.parse(raw);
  }

  async dispatchFix(
    finding: ReviewFinding,
    triage: TriageResult,
    context: PullRequestContext,
  ): Promise<FixDispatchResult> {
    const raw = await this.invokeAgent(this.config.foundryFixAgentName, {
      finding,
      triage,
      prContext: {
        number: context.pr.number,
        title: context.pr.title,
        url: context.pr.url,
        headSha: context.pr.headSha,
        changedFiles: context.changedFiles.slice(0, 50),
        ...(context.targetFilePath ? { targetFilePath: context.targetFilePath } : {}),
        ...(context.targetFileContent
          ? { targetFileContent: context.targetFileContent.slice(0, 16_000) }
          : {}),
      },
    });
    return FixDispatchResultSchema.parse(raw);
  }
}

export function createFoundryClient(config: AppConfig): FoundryAgentClient {
  return config.dryRun
    ? new DryRunFoundryAgentClient()
    : new LiveFoundryAgentClient(config);
}
