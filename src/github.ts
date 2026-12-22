import { ReviewFinding, ReviewFindingSchema } from "./schemas.js";

export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  headSha: string;
  author: string;
  labels: string[];
  body: string;
}

export interface PullRequestContext {
  pr: PullRequestSummary;
  changedFiles: string[];
}

interface GitHubPrResponse {
  number: number;
  title: string;
  html_url: string;
  body: string | null;
  head: { sha: string };
  user: { login: string } | null;
  labels: Array<{ name?: string }>;
}

interface GitHubReviewResponse {
  id: number;
  body: string | null;
  submitted_at: string | null;
  html_url: string;
  user: { login: string } | null;
}

interface GitHubReviewCommentResponse {
  id: number;
  body: string;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  created_at: string;
  html_url: string;
  user: { login: string } | null;
}

interface GitHubIssueCommentResponse {
  id: number;
  body: string;
  created_at: string;
  html_url: string;
  user: { login: string } | null;
}

interface GitHubPrFileResponse {
  filename: string;
}

const NOISE_AUTHORS = new Set([
  "azure-pipelines[bot]",
  "azure-sdk-automation[bot]",
]);

const NOISE_BODY_MARKERS = [
  "<!-- AzurePipelinesStatusComment -->",
  "<!-- api-review-hub:",
  "## Next Steps to Merge",
];

export function isJsMgmtAutoPr(pr: Pick<PullRequestSummary, "author" | "title" | "labels">): boolean {
  const isAutoPrAuthor =
    pr.author === "azure-sdk-automation[bot]" || pr.author === "app/azure-sdk-automation";
  const hasAutoPrTitle = pr.title.startsWith("[AutoPR ");
  const hasMgmtLabel = pr.labels.includes("Mgmt");
  return (isAutoPrAuthor || hasAutoPrTitle) && hasMgmtLabel;
}

export function classifyFindingSource(author: string): ReviewFinding["source"] {
  if (author === "copilot-pull-request-reviewer[bot]" || author === "Copilot") {
    return "copilot-code-review";
  }
  if (author === "github-actions[bot]") {
    return "agentic-workflow";
  }
  if (author.endsWith("[bot]")) {
    return "other";
  }
  return "human";
}

export function isNoiseComment(author: string, body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) {
    return true;
  }
  if (NOISE_AUTHORS.has(author)) {
    return true;
  }
  return NOISE_BODY_MARKERS.some((marker) => trimmed.includes(marker));
}

export class GitHubClient {
  constructor(private readonly token: string) {}

  private async request<T>(apiPath: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`https://api.github.com${apiPath}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "azure-sdk-autofix",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`GitHub API ${apiPath} failed (${response.status}): ${text}`);
    }
    return (await response.json()) as T;
  }

  async replyToReviewComment(
    repo: string,
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<{ html_url: string }> {
    return this.request<{ html_url: string }>(
      `/repos/${repo}/pulls/${prNumber}/comments/${commentId}/replies`,
      {
        method: "POST",
        body: JSON.stringify({ body }),
      },
    );
  }

  async createIssueComment(
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<{ html_url: string }> {
    return this.request<{ html_url: string }>(`/repos/${repo}/issues/${prNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    });
  }

  private toSummary(raw: GitHubPrResponse): PullRequestSummary {
    return {
      number: raw.number,
      title: raw.title,
      url: raw.html_url,
      headSha: raw.head.sha,
      author: raw.user?.login ?? "unknown",
      labels: raw.labels.map((label) => label.name ?? "").filter(Boolean),
      body: raw.body ?? "",
    };
  }

  async getPullRequest(repo: string, prNumber: number): Promise<PullRequestSummary> {
    const raw = await this.request<GitHubPrResponse>(`/repos/${repo}/pulls/${prNumber}`);
    return this.toSummary(raw);
  }

  async listOpenJsAutoPrs(repo: string, limit = 20): Promise<PullRequestSummary[]> {
    const perPage = Math.min(Math.max(limit * 2, 30), 100);
    const rawPrs = await this.request<GitHubPrResponse[]>(
      `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${perPage}`,
    );
    return rawPrs
      .map((raw) => this.toSummary(raw))
      .filter((pr) => isJsMgmtAutoPr(pr))
      .slice(0, limit);
  }

  async getPrContext(repo: string, pr: PullRequestSummary): Promise<PullRequestContext> {
    const files = await this.request<GitHubPrFileResponse[]>(
      `/repos/${repo}/pulls/${pr.number}/files?per_page=100`,
    );
    return {
      pr,
      changedFiles: files.map((file) => file.filename),
    };
  }

  async collectPrFindings(repo: string, pr: PullRequestSummary): Promise<ReviewFinding[]> {
    const [reviews, reviewComments, issueComments] = await Promise.all([
      this.request<GitHubReviewResponse[]>(
        `/repos/${repo}/pulls/${pr.number}/reviews?per_page=100`,
      ),
      this.request<GitHubReviewCommentResponse[]>(
        `/repos/${repo}/pulls/${pr.number}/comments?per_page=100`,
      ),
      this.request<GitHubIssueCommentResponse[]>(
        `/repos/${repo}/issues/${pr.number}/comments?per_page=100`,
      ),
    ]);

    const findings: ReviewFinding[] = [];

    for (const review of reviews) {
      const author = review.user?.login ?? "unknown";
      const body = review.body ?? "";
      if (isNoiseComment(author, body)) {
        continue;
      }
      findings.push(
        ReviewFindingSchema.parse({
          findingId: `review:${review.id}`,
          repo,
          prNumber: pr.number,
          prTitle: pr.title,
          prUrl: pr.url,
          headSha: pr.headSha,
          source: classifyFindingSource(author),
          kind: "review",
          author,
          commentId: review.id,
          body: body.trim(),
          createdAt: review.submitted_at ?? new Date().toISOString(),
          url: review.html_url,
        }),
      );
    }

    for (const comment of reviewComments) {
      const author = comment.user?.login ?? "unknown";
      if (isNoiseComment(author, comment.body)) {
        continue;
      }
      const line = comment.line ?? comment.original_line ?? undefined;
      findings.push(
        ReviewFindingSchema.parse({
          findingId: `review_comment:${comment.id}`,
          repo,
          prNumber: pr.number,
          prTitle: pr.title,
          prUrl: pr.url,
          headSha: pr.headSha,
          source: classifyFindingSource(author),
          kind: "review_comment",
          author,
          commentId: comment.id,
          path: comment.path,
          line: line && line > 0 ? line : undefined,
          body: comment.body.trim(),
          createdAt: comment.created_at,
          url: comment.html_url,
        }),
      );
    }

    for (const comment of issueComments) {
      const author = comment.user?.login ?? "unknown";
      if (isNoiseComment(author, comment.body)) {
        continue;
      }
      findings.push(
        ReviewFindingSchema.parse({
          findingId: `issue_comment:${comment.id}`,
          repo,
          prNumber: pr.number,
          prTitle: pr.title,
          prUrl: pr.url,
          headSha: pr.headSha,
          source: classifyFindingSource(author),
          kind: "issue_comment",
          author,
          commentId: comment.id,
          body: comment.body.trim(),
          createdAt: comment.created_at,
          url: comment.html_url,
        }),
      );
    }

    return findings;
  }
}
