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

export interface InvocationMetrics {
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export interface EvalInvocationResult<T> {
  result?: T;
  error?: string;
  parseError: boolean;
  metrics: InvocationMetrics;
}

export interface RegisteredAgent {
  name: string;
  version: string;
  model: string;
}

export interface FoundryAgentClient {
  setupAgents(): Promise<RegisteredAgent[]>;
  triageFinding(finding: ReviewFinding, context: PullRequestContext): Promise<TriageResult>;
  dispatchFix(
    finding: ReviewFinding,
    triage: TriageResult,
    context: PullRequestContext,
  ): Promise<FixDispatchResult>;
  registerEvalAgent?(
    kind: "triage" | "fix",
    modelDeployment: string,
  ): Promise<RegisteredAgent>;
  evaluateTriage?(
    agentName: string,
    finding: ReviewFinding,
    context: PullRequestContext,
  ): Promise<EvalInvocationResult<TriageResult>>;
  evaluateFix?(
    agentName: string,
    finding: ReviewFinding,
    triage: TriageResult,
    context: PullRequestContext,
  ): Promise<EvalInvocationResult<FixDispatchResult>>;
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
  async setupAgents(): Promise<RegisteredAgent[]> {
    return [
      { name: "dry-run-triage", version: "0", model: "dry-run" },
      { name: "dry-run-fix", version: "0", model: "dry-run" },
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

  async registerEvalAgent(
    kind: "triage" | "fix",
    modelDeployment: string,
  ): Promise<RegisteredAgent> {
    return { name: `dry-run-${kind}-eval`, version: "0", model: modelDeployment };
  }

  async evaluateTriage(
    _agentName: string,
    finding: ReviewFinding,
  ): Promise<EvalInvocationResult<TriageResult>> {
    return {
      result: await this.triageFinding(finding),
      parseError: false,
      metrics: { latencyMs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    };
  }

  async evaluateFix(
    _agentName: string,
    finding: ReviewFinding,
    triage: TriageResult,
  ): Promise<EvalInvocationResult<FixDispatchResult>> {
    return {
      result: await this.dispatchFix(finding, triage),
      parseError: false,
      metrics: { latencyMs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    };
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
    modelDeployment: string,
  ): Promise<RegisteredAgent> {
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
          model: modelDeployment,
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
      model: modelDeployment,
    };
  }

  async setupAgents(): Promise<RegisteredAgent[]> {
    const triage = await this.createAgentVersion(
      this.config.foundryTriageAgentName,
      "Triages Azure SDK AutoPR review comments into structured verdicts and owning sources.",
      this.triagePrompt,
      this.config.foundryTriageModelDeployment,
    );
    const fix = await this.createAgentVersion(
      this.config.foundryFixAgentName,
      "Prepares bounded draft fix plans for confirmed Azure SDK AutoPR findings.",
      this.fixPrompt,
      this.config.foundryFixModelDeployment,
    );
    return [triage, fix];
  }

  async registerEvalAgent(
    kind: "triage" | "fix",
    modelDeployment: string,
  ): Promise<RegisteredAgent> {
    const baseName =
      kind === "triage"
        ? this.config.foundryTriageAgentName
        : this.config.foundryFixAgentName;
    const sanitized = modelDeployment.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    const evalAgentName = `${baseName}-eval-${sanitized}`;
    const description =
      kind === "triage"
        ? `Eval Triage agent (${modelDeployment})`
        : `Eval Fix agent (${modelDeployment})`;
    const instructions = kind === "triage" ? this.triagePrompt : this.fixPrompt;
    return this.createAgentVersion(evalAgentName, description, instructions, modelDeployment);
  }

  private async invokeAgentRaw(
    agentName: string,
    payload: unknown,
  ): Promise<{ outputText: string; metrics: InvocationMetrics }> {
    const endpoint = this.config.foundryProjectEndpoint.replace(/\/+$/, "");
    const url = `${endpoint}/openai/responses?api-version=${encodeURIComponent(this.config.foundryApiVersion)}`;
    const authHeaders = await this.getAuthHeaders();

    const startedAt = performance.now();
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
    const latencyMs = Math.round(performance.now() - startedAt);

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Foundry agent "${agentName}" call failed (${response.status}): ${text}`);
    }

    const body = (await response.json()) as {
      output_text?: string;
      output?: Array<{ content?: Array<{ text?: string }> }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
      };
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

    return {
      outputText,
      metrics: {
        latencyMs,
        inputTokens: body.usage?.input_tokens ?? 0,
        outputTokens: body.usage?.output_tokens ?? 0,
        cachedTokens: body.usage?.input_tokens_details?.cached_tokens ?? 0,
      },
    };
  }

  private async invokeAgent(agentName: string, payload: unknown): Promise<unknown> {
    const { outputText } = await this.invokeAgentRaw(agentName, payload);
    return extractJsonObject(outputText);
  }

  private buildTriagePayload(finding: ReviewFinding, context: PullRequestContext): unknown {
    return {
      finding,
      prContext: {
        number: context.pr.number,
        title: context.pr.title,
        url: context.pr.url,
        labels: context.pr.labels,
        changedFiles: context.changedFiles.slice(0, 50),
        prBody: context.pr.body.slice(0, 4000),
      },
    };
  }

  private buildFixPayload(
    finding: ReviewFinding,
    triage: TriageResult,
    context: PullRequestContext,
  ): unknown {
    return {
      finding,
      triage,
      prContext: {
        number: context.pr.number,
        title: context.pr.title,
        url: context.pr.url,
        changedFiles: context.changedFiles.slice(0, 50),
      },
    };
  }

  async triageFinding(finding: ReviewFinding, context: PullRequestContext): Promise<TriageResult> {
    const raw = await this.invokeAgent(
      this.config.foundryTriageAgentName,
      this.buildTriagePayload(finding, context),
    );
    return TriageResultSchema.parse(raw);
  }

  async dispatchFix(
    finding: ReviewFinding,
    triage: TriageResult,
    context: PullRequestContext,
  ): Promise<FixDispatchResult> {
    const raw = await this.invokeAgent(
      this.config.foundryFixAgentName,
      this.buildFixPayload(finding, triage, context),
    );
    return FixDispatchResultSchema.parse(raw);
  }

  async evaluateTriage(
    agentName: string,
    finding: ReviewFinding,
    context: PullRequestContext,
  ): Promise<EvalInvocationResult<TriageResult>> {
    try {
      const { outputText, metrics } = await this.invokeAgentRaw(
        agentName,
        this.buildTriagePayload(finding, context),
      );
      try {
        const parsed = TriageResultSchema.parse(extractJsonObject(outputText));
        return { result: parsed, parseError: false, metrics };
      } catch (parseErr) {
        return {
          error: parseErr instanceof Error ? parseErr.message : String(parseErr),
          parseError: true,
          metrics,
        };
      }
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
        parseError: false,
        metrics: { latencyMs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      };
    }
  }

  async evaluateFix(
    agentName: string,
    finding: ReviewFinding,
    triage: TriageResult,
    context: PullRequestContext,
  ): Promise<EvalInvocationResult<FixDispatchResult>> {
    try {
      const { outputText, metrics } = await this.invokeAgentRaw(
        agentName,
        this.buildFixPayload(finding, triage, context),
      );
      try {
        const parsed = FixDispatchResultSchema.parse(extractJsonObject(outputText));
        return { result: parsed, parseError: false, metrics };
      } catch (parseErr) {
        return {
          error: parseErr instanceof Error ? parseErr.message : String(parseErr),
          parseError: true,
          metrics,
        };
      }
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
        parseError: false,
        metrics: { latencyMs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      };
    }
  }
}

export function createFoundryClient(config: AppConfig): FoundryAgentClient {
  return config.dryRun
    ? new DryRunFoundryAgentClient()
    : new LiveFoundryAgentClient(config);
}
