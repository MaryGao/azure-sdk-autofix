import { ReviewFinding, ReviewFindingSchema } from "./schemas.js";

export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  headSha: string;
  author: string;
  labels: string[];
  body: string;
  createdAt?: string;
}

export interface TriageEvidence {
  diffHunk?: string;
  threadReplies?: Array<{ author: string; body: string; createdAt: string }>;
  packageInfo?: {
    packageDir: string;
    name?: string;
    version?: string;
    changelogExcerpt?: string;
  };
  specApproval?: {
    status: string;
    severity: string;
    specPrUrl?: string;
    matchedLabels: string[];
    summary: string;
  };
}

export interface PullRequestContext {
  pr: PullRequestSummary;
  changedFiles: string[];
  changedFilePatches?: Record<string, string>;
  targetFilePath?: string;
  targetFileContent?: string;
  triageEvidence?: TriageEvidence;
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
  created_at?: string;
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
  pull_request_review_id?: number | null;
  in_reply_to_id?: number | null;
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
  patch?: string;
}

export interface PrReviewCommentRecord {
  id: number;
  inReplyToId?: number;
  author: string;
  body: string;
  path?: string;
  line?: number;
  createdAt: string;
  url: string;
}

const NOISE_AUTHORS = new Set([
  "azure-pipelines[bot]",
  "azure-sdk-automation[bot]",
]);

export const AUTOFIX_COMMENT_MARKER = "<!-- azure-sdk-autofix -->";

const NOISE_BODY_MARKERS = [
  "<!-- AzurePipelinesStatusComment -->",
  "<!-- api-review-hub:",
  "## Next Steps to Merge",
  AUTOFIX_COMMENT_MARKER,
  "Confirmed as a tooling issue, tracked in ",
  "— Needs human investigation (",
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

const AUTOMATED_REVIEW_SOURCES = new Set<ReviewFinding["source"]>([
  "copilot-code-review",
  "agentic-workflow",
]);

/**
 * Removes duplicate findings by findingId and drops top-level automated review
 * summaries (Copilot / mgmt-reviewer) when the same review also emitted one or
 * more inline review comments. Standalone overview-only reviews (with no inline
 * comments attached to that review) and human reviews are preserved.
 */
export function deduplicateFindings(findings: ReviewFinding[]): ReviewFinding[] {
  const seenIds = new Set<string>();
  const unique: ReviewFinding[] = [];
  for (const finding of findings) {
    if (seenIds.has(finding.findingId)) {
      continue;
    }
    seenIds.add(finding.findingId);
    unique.push(finding);
  }

  const reviewIdsWithInlineComments = new Set<number>();
  for (const finding of unique) {
    if (finding.kind === "review_comment" && finding.reviewId !== undefined) {
      reviewIdsWithInlineComments.add(finding.reviewId);
    }
  }

  return unique.filter((finding) => {
    if (
      finding.kind === "review" &&
      AUTOMATED_REVIEW_SOURCES.has(finding.source) &&
      reviewIdsWithInlineComments.has(finding.commentId)
    ) {
      return false;
    }
    return true;
  });
}

export function parseNextPageUrl(linkHeader: string | null): string | undefined {
  if (!linkHeader) {
    return undefined;
  }
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
    if (match && match[2] === "next") {
      return match[1];
    }
  }
  return undefined;
}

export class GitHubApiError extends Error {
  constructor(
    public readonly apiPath: string,
    public readonly status: number,
    public readonly retryable: boolean,
    public readonly responseBody: string,
  ) {
    super(`GitHub API ${apiPath} failed (${status}): ${responseBody}`);
    this.name = "GitHubApiError";
  }
}

export interface GitHubClientOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_PAGES = 20;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitedStatus(status: number, headers: Headers, body: string): boolean {
  if (status === 429) {
    return true;
  }
  if (status !== 403) {
    return false;
  }
  if (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")) {
    return true;
  }
  return /rate limit/i.test(body);
}

function isRetryableStatus(status: number, headers: Headers, body: string): boolean {
  if (status >= 500 && status <= 599) {
    return true;
  }
  return isRateLimitedStatus(status, headers, body);
}

function computeRetryDelayMs(
  attempt: number,
  headers: Headers | undefined,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  const retryAfter = headers?.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, maxDelayMs);
    }
    const retryDate = Date.parse(retryAfter);
    if (Number.isFinite(retryDate)) {
      return Math.min(Math.max(0, retryDate - Date.now()), maxDelayMs);
    }
  }

  const rateLimitReset = headers?.get("x-ratelimit-reset");
  if (rateLimitReset && headers?.get("x-ratelimit-remaining") === "0") {
    const resetEpochSec = Number(rateLimitReset);
    if (Number.isFinite(resetEpochSec)) {
      const waitMs = Math.max(0, resetEpochSec * 1000 - Date.now() + 1000);
      return Math.min(waitMs, maxDelayMs);
    }
  }

  return Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
}

export class GitHubClient {
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(
    private readonly token: string,
    options: GitHubClientOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 1000;
    this.maxDelayMs = options.maxDelayMs ?? 30000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
  }

  private resolveUrl(apiPathOrUrl: string): string {
    if (apiPathOrUrl.startsWith("https://") || apiPathOrUrl.startsWith("http://")) {
      return apiPathOrUrl;
    }
    return `https://api.github.com${apiPathOrUrl}`;
  }

  private async requestWithResponse<T>(
    apiPathOrUrl: string,
    init?: RequestInit,
  ): Promise<{ data: T; headers: Headers }> {
    const url = this.resolveUrl(apiPathOrUrl);

    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const response = await this.fetchImpl(url, {
          ...init,
          signal: init?.signal ?? controller.signal,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${this.token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "azure-sdk-autofix",
            ...(init?.body ? { "Content-Type": "application/json" } : {}),
            ...(init?.headers ?? {}),
          },
        });

        if (response.ok) {
          if (response.status === 204) {
            return { data: undefined as T, headers: response.headers };
          }
          const bodyText = await response.text();
          const data = bodyText.trim() ? (JSON.parse(bodyText) as T) : (undefined as T);
          return { data, headers: response.headers };
        }

        const text = await response.text();
        const retryable = isRetryableStatus(response.status, response.headers, text);
        if (retryable && attempt < this.maxRetries) {
          const delayMs = computeRetryDelayMs(
            attempt,
            response.headers,
            this.baseDelayMs,
            this.maxDelayMs,
          );
          await this.sleepImpl(delayMs);
          continue;
        }

        throw new GitHubApiError(apiPathOrUrl, response.status, retryable, text);
      } catch (error) {
        if (error instanceof GitHubApiError) {
          throw error;
        }
        if (attempt < this.maxRetries) {
          const delayMs = computeRetryDelayMs(attempt, undefined, this.baseDelayMs, this.maxDelayMs);
          await this.sleepImpl(delayMs);
          continue;
        }
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  private async request<T>(apiPath: string, init?: RequestInit): Promise<T> {
    const { data } = await this.requestWithResponse<T>(apiPath, init);
    return data;
  }

  private async requestPaginated<T>(
    initialApiPath: string,
    options: { maxPages?: number; shouldStop?: (items: T[]) => boolean } = {},
  ): Promise<T[]> {
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    const collected: T[] = [];
    let nextUrl: string | undefined = initialApiPath;

    for (let page = 0; nextUrl && page < maxPages; page++) {
      const { data, headers } = await this.requestWithResponse<T[]>(nextUrl);
      collected.push(...data);
      if (options.shouldStop?.(collected)) {
        break;
      }
      nextUrl = parseNextPageUrl(headers.get("link"));
    }
    return collected;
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
    const raw = await this.requestPaginated<GitHubIssueCommentResponse>(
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
    const raw = await this.requestPaginated<GitHubIssueResponse>(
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
      ...(raw.created_at ? { createdAt: raw.created_at } : {}),
    };
  }

  async getPullRequest(repo: string, prNumber: number): Promise<PullRequestSummary> {
    const raw = await this.request<GitHubPrResponse>(`/repos/${repo}/pulls/${prNumber}`);
    return this.toSummary(raw);
  }

  async listOpenJsAutoPrs(
    repo: string,
    limit = 20,
    maxAgeDays = 7,
    nowMs = Date.now(),
  ): Promise<PullRequestSummary[]> {
    const perPage = Math.min(Math.max(limit * 2, 30), 100);
    const matching: PullRequestSummary[] = [];
    const seenPrNumbers = new Set<number>();
    const cutoffMs = maxAgeDays > 0 ? nowMs - maxAgeDays * 24 * 60 * 60 * 1000 : undefined;

    await this.requestPaginated<GitHubPrResponse>(
      `/repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=${perPage}`,
      {
        maxPages: 10,
        shouldStop: (items) => {
          let reachedOlderThanCutoff = false;
          for (const raw of items) {
            if (seenPrNumbers.has(raw.number)) {
              continue;
            }
            seenPrNumbers.add(raw.number);
            if (cutoffMs !== undefined && raw.created_at) {
              const createdMs = Date.parse(raw.created_at);
              if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
                reachedOlderThanCutoff = true;
                continue;
              }
            }
            const summary = this.toSummary(raw);
            if (isJsMgmtAutoPr(summary)) {
              matching.push(summary);
            }
          }
          return matching.length >= limit || reachedOlderThanCutoff;
        },
      },
    );

    return matching.slice(0, limit);
  }

  async listPrReviewComments(repo: string, prNumber: number): Promise<PrReviewCommentRecord[]> {
    const raw = await this.requestPaginated<GitHubReviewCommentResponse>(
      `/repos/${repo}/pulls/${prNumber}/comments?per_page=100`,
    );
    return raw.map((comment) => ({
      id: comment.id,
      ...(comment.in_reply_to_id ? { inReplyToId: comment.in_reply_to_id } : {}),
      author: comment.user?.login ?? "unknown",
      body: comment.body,
      ...(comment.path ? { path: comment.path } : {}),
      ...(comment.line ?? comment.original_line
        ? { line: (comment.line ?? comment.original_line) as number }
        : {}),
      createdAt: comment.created_at,
      url: comment.html_url,
    }));
  }

  async getPrContext(repo: string, pr: PullRequestSummary): Promise<PullRequestContext> {
    const files = await this.requestPaginated<GitHubPrFileResponse>(
      `/repos/${repo}/pulls/${pr.number}/files?per_page=100`,
    );
    const changedFilePatches: Record<string, string> = {};
    for (const file of files.slice(0, 60)) {
      if (file.patch) {
        changedFilePatches[file.filename] = file.patch.slice(0, 4000);
      }
    }
    return {
      pr,
      changedFiles: files.map((file) => file.filename),
      ...(Object.keys(changedFilePatches).length > 0 ? { changedFilePatches } : {}),
    };
  }

  async collectPrFindings(repo: string, pr: PullRequestSummary): Promise<ReviewFinding[]> {
    const [reviews, reviewComments, issueComments] = await Promise.all([
      this.requestPaginated<GitHubReviewResponse>(
        `/repos/${repo}/pulls/${pr.number}/reviews?per_page=100`,
      ),
      this.requestPaginated<GitHubReviewCommentResponse>(
        `/repos/${repo}/pulls/${pr.number}/comments?per_page=100`,
      ),
      this.requestPaginated<GitHubIssueCommentResponse>(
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
      const reviewId =
        comment.pull_request_review_id && comment.pull_request_review_id > 0
          ? comment.pull_request_review_id
          : undefined;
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
          reviewId,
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

    return deduplicateFindings(findings);
  }
}
