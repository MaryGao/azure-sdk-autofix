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
  targetFilePath?: string;
  targetFileContent?: string;
}

export interface GitHubIssueSummary {
  id: number;
  number: number;
  title: string;
  body: string;
  state: string;
  comments?: number;
  html_url: string;
}

interface GitHubIssueResponse {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  comments?: number;
  html_url: string;
}

export function parseIssueRef(ref: string): { repo: string; issueNumber: number } {
  const trimmed = ref.trim();
  const urlMatch = trimmed.match(
    /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)(?:[/?#].*)?$/i,
  );
  if (urlMatch) {
    return { repo: urlMatch[1], issueNumber: Number(urlMatch[2]) };
  }
  const shortMatch = trimmed.match(/^([^/\s#]+\/[^/\s#]+)#(\d+)$/);
  if (shortMatch) {
    return { repo: shortMatch[1], issueNumber: Number(shortMatch[2]) };
  }
  throw new Error(
    `Invalid GitHub issue reference "${ref}". Expected "owner/repo#123" or GitHub issue URL.`,
  );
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
    if (response.status === 204) {
      return undefined as T;
    }
    const text = await response.text();
    if (!text.trim()) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  private toIssueSummary(raw: GitHubIssueResponse): GitHubIssueSummary {
    return {
      id: raw.id,
      number: raw.number,
      title: raw.title,
      body: raw.body ?? "",
      state: raw.state,
      ...(raw.comments !== undefined ? { comments: raw.comments } : {}),
      html_url: raw.html_url,
    };
  }

  async getIssue(repo: string, issueNumber: number): Promise<GitHubIssueSummary> {
    const raw = await this.request<GitHubIssueResponse>(`/repos/${repo}/issues/${issueNumber}`);
    return this.toIssueSummary(raw);
  }

  async listIssueComments(
    repo: string,
    issueNumber: number,
  ): Promise<Array<{ id: number; author: string; body: string; createdAt: string; url: string }>> {
    const raw = await this.request<GitHubIssueCommentResponse[]>(
      `/repos/${repo}/issues/${issueNumber}/comments?per_page=100`,
    );
    return raw.map((comment) => ({
      id: comment.id,
      author: comment.user?.login ?? "unknown",
      body: comment.body,
      createdAt: comment.created_at,
      url: comment.html_url,
    }));
  }

  async listSubIssues(repo: string, parentIssueNumber: number): Promise<GitHubIssueSummary[]> {
    const raw = await this.request<GitHubIssueResponse[]>(
      `/repos/${repo}/issues/${parentIssueNumber}/sub_issues?per_page=100`,
    );
    return raw.map((item) => this.toIssueSummary(item));
  }

  async createIssue(
    repo: string,
    title: string,
    body: string,
    labels?: string[],
  ): Promise<GitHubIssueSummary> {
    const raw = await this.request<GitHubIssueResponse>(`/repos/${repo}/issues`, {
      method: "POST",
      body: JSON.stringify({
        title,
        body,
        ...(labels && labels.length > 0 ? { labels } : {}),
      }),
    });
    return this.toIssueSummary(raw);
  }

  async addSubIssue(repo: string, parentIssueNumber: number, subIssueId: number): Promise<void> {
    await this.request<unknown>(`/repos/${repo}/issues/${parentIssueNumber}/sub_issues`, {
      method: "POST",
      body: JSON.stringify({ sub_issue_id: subIssueId }),
    });
  }

  async listCommitPullRequests(repo: string, commitSha: string): Promise<PullRequestSummary[]> {
    const raw = await this.request<GitHubPrResponse[]>(
      `/repos/${repo}/commits/${encodeURIComponent(commitSha)}/pulls`,
    );
    return raw.map((item) => this.toSummary(item));
  }

  async getFileContent(
    repo: string,
    filePath: string,
    ref: string,
  ): Promise<string | undefined> {
    const encodedPath = filePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    try {
      const raw = await this.request<{ content?: string; encoding?: string; size?: number }>(
        `/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      );
      if (!raw?.content || raw.encoding !== "base64") {
        return undefined;
      }
      if (raw.size !== undefined && raw.size > 100_000) {
        return undefined;
      }
      return Buffer.from(raw.content.replace(/\n/g, ""), "base64").toString("utf8");
    } catch {
      return undefined;
    }
  }

  async dispatchWorkflow(
    repo: string,
    workflowFile: string,
    ref: string,
    inputs: Record<string, string>,
  ): Promise<{ workflowUrl: string }> {
    await this.request<void>(
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
      {
        method: "POST",
        body: JSON.stringify({ ref, inputs }),
      },
    );
    return {
      workflowUrl: `https://github.com/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}`,
    };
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
