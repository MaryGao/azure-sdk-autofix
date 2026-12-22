import {
  GitHubClient,
  PrReviewCommentRecord,
  PullRequestContext,
  TriageEvidence,
} from "../github.js";
import { getLanguageProfile, inferLanguageFromRepo } from "../languages.js";
import { ReviewFinding } from "../schemas.js";
import { checkSpecBreakingChangeApproval, SpecPrReader } from "./spec-approval.js";

export type TriageToolReader = Partial<
  Pick<GitHubClient, "getFileContent" | "listPrReviewComments"> & SpecPrReader
>;

export interface TriageToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}

export const TRIAGE_TOOL_DEFINITIONS: TriageToolDefinition[] = [
  {
    type: "function",
    name: "get_diff_hunk",
    description:
      "Return the unified diff patch hunk for a changed file in the current PR, optionally centered around a line number.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path in the PR." },
        line: { type: "number", description: "Optional 1-based line number to focus around." },
      },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "get_pr_thread",
    description:
      "Return existing reply comments on the review comment thread so you can check whether a human already explained or resolved it.",
    parameters: {
      type: "object",
      properties: {
        commentId: { type: "number", description: "Review comment ID." },
      },
      required: ["commentId"],
    },
  },
  {
    type: "function",
    name: "get_package_info",
    description:
      "Return package.json (name, version) and the top of CHANGELOG.md for the SDK package containing a file path.",
    parameters: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Repo-relative file path inside the SDK package (e.g. sdk/maps/arm-maps/src/...).",
        },
      },
      required: ["filePath"],
    },
  },
  {
    type: "function",
    name: "get_spec_pr_summary",
    description:
      "Trace the AutoPR back to its originating azure-rest-api-specs PR and return breaking-change approval label status.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
];

/**
 * Infers the SDK package directory from a repo-relative file path across JS, Go, and Python repos.
 */
export function inferPackageDir(filePath?: string, repo?: string): string | undefined {
  return getLanguageProfile(repo).inferPackageDir(filePath);
}

export function extractDiffHunk(
  patch: string | undefined,
  line?: number,
  maxChars = 2000,
): string | undefined {
  if (!patch?.trim()) {
    return undefined;
  }
  if (!line || patch.length <= maxChars) {
    return patch.slice(0, maxChars);
  }

  // Split by unified diff hunk headers and return the hunk covering `line` if found.
  const hunks = patch.split(/(?=^@@ )/m);
  for (const hunk of hunks) {
    const match = hunk.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!match) {
      continue;
    }
    const start = Number(match[1]);
    const length = match[2] ? Number(match[2]) : 1;
    if (line >= start - 5 && line <= start + length + 5) {
      return hunk.slice(0, maxChars);
    }
  }
  return patch.slice(0, maxChars);
}

export function filterThreadReplies(
  allComments: PrReviewCommentRecord[],
  commentId: number,
): Array<{ author: string; body: string; createdAt: string }> {
  const target = allComments.find((c) => c.id === commentId);
  const rootId = target?.inReplyToId ?? commentId;

  return allComments
    .filter((c) => c.id !== commentId && (c.id === rootId || c.inReplyToId === rootId))
    .slice(0, 10)
    .map((c) => ({
      author: c.author,
      body: c.body.slice(0, 800),
      createdAt: c.createdAt,
    }));
}

export async function getPackageInfo(
  repo: string,
  ref: string,
  filePath: string | undefined,
  github: Pick<TriageToolReader, "getFileContent">,
): Promise<TriageEvidence["packageInfo"] | undefined> {
  const profile = getLanguageProfile(repo);
  const packageDir = profile.inferPackageDir(filePath);
  if (!packageDir || !github.getFileContent) {
    return undefined;
  }

  const primaryManifest = profile.packageManifestFiles[0];
  const [manifestRaw, changelogRaw] = await Promise.all([
    github.getFileContent(repo, `${packageDir}/${primaryManifest}`, ref).catch(() => undefined),
    github.getFileContent(repo, `${packageDir}/${profile.changelogFile}`, ref).catch(() => undefined),
  ]);

  let name: string | undefined;
  let version: string | undefined;
  if (manifestRaw) {
    if (profile.language === "js") {
      try {
        const parsed = JSON.parse(manifestRaw) as { name?: string; version?: string };
        name = parsed.name;
        version = parsed.version;
      } catch {
        // Ignore malformed package.json
      }
    } else if (profile.language === "go") {
      const modMatch = manifestRaw.match(/^\s*module\s+(\S+)/m);
      if (modMatch) {
        name = modMatch[1];
      }
    } else if (profile.language === "python") {
      const nameMatch = manifestRaw.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      const verMatch = manifestRaw.match(/^\s*version\s*=\s*["']([^"']+)["']/m);
      name = nameMatch?.[1];
      version = verMatch?.[1];
    }
  }

  const changelogExcerpt = changelogRaw ? changelogRaw.slice(0, 1500) : undefined;
  if (!name && !version && !changelogExcerpt) {
    return undefined;
  }

  return {
    packageDir,
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    ...(changelogExcerpt ? { changelogExcerpt } : {}),
  };
}

/**
 * Automatically enriches PullRequestContext with high-signal, read-only evidence
 * (diff hunk, review thread replies, package.json/CHANGELOG.md, and spec PR status)
 * before invoking the Foundry Triage Agent.
 */
export async function enrichTriageContext(
  finding: ReviewFinding,
  context: PullRequestContext,
  github: TriageToolReader,
): Promise<PullRequestContext> {
  const evidence: TriageEvidence = {};

  // 1. Diff hunk for the finding's file
  if (finding.path && context.changedFilePatches?.[finding.path]) {
    const hunk = extractDiffHunk(context.changedFilePatches[finding.path], finding.line);
    if (hunk) {
      evidence.diffHunk = hunk;
    }
  }

  const tasks: Array<Promise<void>> = [];

  // 2. Thread replies for inline review comments
  if (finding.kind === "review_comment" && github.listPrReviewComments) {
    tasks.push(
      github
        .listPrReviewComments(finding.repo, finding.prNumber)
        .then((comments) => {
          const replies = filterThreadReplies(comments, finding.commentId);
          if (replies.length > 0) {
            evidence.threadReplies = replies;
          }
        })
        .catch(() => undefined),
    );
  }

  // 3. Package metadata (package.json/go.mod/pyproject.toml + CHANGELOG.md excerpt)
  const targetFile = finding.path ?? context.changedFiles.find((f) => inferPackageDir(f, finding.repo));
  if (targetFile && github.getFileContent) {
    tasks.push(
      getPackageInfo(finding.repo, finding.headSha, targetFile, github)
        .then((info) => {
          if (info) {
            evidence.packageInfo = info;
          }
        })
        .catch(() => undefined),
    );
  }

  // 4. Spec PR breaking-change approval check when PR body references specs
  if (
    context.pr.body &&
    /azure-rest-api-specs/i.test(context.pr.body) &&
    github.getPullRequest
  ) {
    const language = inferLanguageFromRepo(finding.repo);
    tasks.push(
      checkSpecBreakingChangeApproval(
        context.pr.body,
        {
          getPullRequest: github.getPullRequest,
          listCommitPullRequests: github.listCommitPullRequests ?? (async () => []),
        },
        language,
      )
        .then((specCheck) => {
          if (specCheck.status !== "unknown") {
            evidence.specApproval = {
              status: specCheck.status,
              severity: specCheck.severity,
              ...(specCheck.specPrUrl ? { specPrUrl: specCheck.specPrUrl } : {}),
              matchedLabels: specCheck.matchedLabels,
              summary: specCheck.summary,
            };
          }
        })
        .catch(() => undefined),
    );
  }

  await Promise.all(tasks);

  if (Object.keys(evidence).length === 0) {
    return context;
  }

  return {
    ...context,
    triageEvidence: evidence,
  };
}

/**
 * Executes a single read-only Triage tool call (used when Foundry Responses API
 * emits `function_call` items in multi-turn tool-using triage).
 */
export async function executeTriageToolCall(
  toolName: string,
  args: Record<string, unknown>,
  finding: ReviewFinding,
  context: PullRequestContext,
  github: TriageToolReader,
): Promise<unknown> {
  if (toolName === "get_diff_hunk") {
    const filePath = typeof args.path === "string" ? args.path : finding.path;
    const line = typeof args.line === "number" ? args.line : finding.line;
    const patch = filePath ? context.changedFilePatches?.[filePath] : undefined;
    return {
      path: filePath ?? null,
      diffHunk: extractDiffHunk(patch, line) ?? null,
    };
  }

  if (toolName === "get_pr_thread") {
    const commentId = typeof args.commentId === "number" ? args.commentId : finding.commentId;
    if (!github.listPrReviewComments) {
      return { replies: [] };
    }
    const comments = await github.listPrReviewComments(finding.repo, finding.prNumber);
    return { replies: filterThreadReplies(comments, commentId) };
  }

  if (toolName === "get_package_info") {
    const filePath = typeof args.filePath === "string" ? args.filePath : finding.path;
    const info = await getPackageInfo(finding.repo, finding.headSha, filePath, github);
    return info ?? { packageDir: null };
  }

  if (toolName === "get_spec_pr_summary") {
    if (!github.getPullRequest) {
      return { status: "unknown", summary: "Spec PR reader unavailable." };
    }
    return checkSpecBreakingChangeApproval(context.pr.body, {
      getPullRequest: github.getPullRequest,
      listCommitPullRequests: github.listCommitPullRequests ?? (async () => []),
    });
  }

  return { error: `Unknown read-only triage tool "${toolName}".` };
}
