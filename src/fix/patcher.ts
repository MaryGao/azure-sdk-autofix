import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CodeEdit } from "../schemas.js";

export interface EditDiffPreview {
  path: string;
  description: string;
  oldText: string;
  newText: string;
}

export interface PatchApplyResult {
  dryRun: boolean;
  appliedFiles: string[];
  diffs: EditDiffPreview[];
}

export function resolveSafeRepoPath(repoRoot: string, relativePath: string): string {
  const trimmed = relativePath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    throw new Error(`Invalid edit path "${relativePath}": must be a relative path inside the repository.`);
  }
  const normalizedRoot = path.resolve(repoRoot);
  const resolved = path.resolve(normalizedRoot, trimmed);
  const rel = path.relative(normalizedRoot, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Unsafe edit path "${relativePath}": escapes repository root.`);
  }
  return resolved;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) {
      return count;
    }
    count++;
    index = found + needle.length;
  }
}

export function applyCodeEdits(
  repoRoot: string,
  edits: CodeEdit[],
  options?: { dryRun?: boolean },
): PatchApplyResult {
  const dryRun = options?.dryRun ?? false;
  if (edits.length === 0) {
    throw new Error("Fix plan contains no code edits to apply.");
  }

  // Validate and compute all resulting file contents in memory first (atomic all-or-nothing).
  const fileBuffers = new Map<string, { absPath: string; content: string }>();
  const diffs: EditDiffPreview[] = [];

  for (const edit of edits) {
    const absPath = resolveSafeRepoPath(repoRoot, edit.path);
    const key = path.relative(path.resolve(repoRoot), absPath).replace(/\\/g, "/");

    let entry = fileBuffers.get(key);
    if (!entry) {
      if (!existsSync(absPath)) {
        throw new Error(`Target file "${edit.path}" does not exist in "${repoRoot}".`);
      }
      entry = { absPath, content: readFileSync(absPath, "utf8") };
      fileBuffers.set(key, entry);
    }

    const occurrences = countOccurrences(entry.content, edit.oldText);
    if (occurrences === 0) {
      throw new Error(
        `Edit failed for "${edit.path}": oldText was not found in target file.`,
      );
    }
    if (occurrences > 1) {
      throw new Error(
        `Edit failed for "${edit.path}": oldText matched ${occurrences} times (must match uniquely).`,
      );
    }

    entry.content = entry.content.replace(edit.oldText, edit.newText);
    diffs.push({
      path: key,
      description: edit.description,
      oldText: edit.oldText,
      newText: edit.newText,
    });
  }

  if (!dryRun) {
    for (const entry of fileBuffers.values()) {
      writeFileSync(entry.absPath, entry.content, "utf8");
    }
  }

  return {
    dryRun,
    appliedFiles: Array.from(fileBuffers.keys()),
    diffs,
  };
}
