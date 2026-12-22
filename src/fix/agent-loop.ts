import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CodeEdit, CodeEditSchema, ReviewFinding, TriageResult } from "../schemas.js";
import { applyCodeEdits, resolveSafeRepoPath } from "./patcher.js";
import {
  resolveValidationPreset,
  runAllowlistedValidation,
  ValidationCommandRunner,
  ValidationExecutionResult,
  ValidationPreset,
} from "./validation.js";

export const FixToolCallSchema = z.discriminatedUnion("tool", [
  z.object({
    tool: z.literal("read_file"),
    path: z.string().min(1),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  }),
  z.object({
    tool: z.literal("search_code"),
    query: z.string().min(1),
    subdir: z.string().optional(),
  }),
  z.object({
    tool: z.literal("apply_edits"),
    edits: z.array(CodeEditSchema).min(1),
  }),
  z.object({
    tool: z.literal("run_validation"),
    preset: z.string().optional(),
    packagePath: z.string().optional(),
  }),
  z.object({
    tool: z.literal("get_git_diff"),
  }),
]);

export type FixToolCall = z.infer<typeof FixToolCallSchema>;

export const FixLoopStepResponseSchema = z.object({
  done: z.boolean(),
  canFixDirectly: z.boolean().default(true),
  thought: z.string().optional(),
  toolCalls: z.array(FixToolCallSchema).optional(),
  summary: z.string().optional(),
  prTitle: z.string().optional(),
  prBody: z.string().optional(),
  validationPreset: z.string().optional(),
  packagePath: z.string().optional(),
});

export type FixLoopStepResponse = z.infer<typeof FixLoopStepResponseSchema>;

export interface FixToolExecutionRecord {
  tool: FixToolCall["tool"];
  ok: boolean;
  output: string;
}

export interface FixLoopTurnRecord {
  turn: number;
  thought?: string;
  toolResults: FixToolExecutionRecord[];
}

export interface FixLoopInput {
  finding: ReviewFinding;
  triage: TriageResult;
  turn: number;
  maxTurns: number;
  history: FixLoopTurnRecord[];
  appliedFiles: string[];
  lastValidation?: ValidationExecutionResult;
}

export type FixLoopStepProvider = (input: FixLoopInput) => Promise<FixLoopStepResponse>;

export interface IterativeFixLoopResult {
  ok: boolean;
  status: "validated" | "cannot_fix" | "validation_failed" | "max_turns_reached" | "no_changes";
  turnsUsed: number;
  appliedFiles: string[];
  validationPreset: ValidationPreset;
  lastValidation?: ValidationExecutionResult;
  summary: string;
  prTitle?: string;
  prBody?: string;
  history: FixLoopTurnRecord[];
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".rush", "coverage"]);

export function readSafeRepoFileSlice(
  repoRoot: string,
  relativePath: string,
  startLine = 1,
  endLine?: number,
): string {
  const absPath = resolveSafeRepoPath(repoRoot, relativePath);
  if (!existsSync(absPath)) {
    throw new Error(`File "${relativePath}" does not exist.`);
  }
  const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
  const safeStart = Math.max(1, startLine);
  const safeEnd = Math.min(lines.length, endLine ? Math.min(endLine, safeStart + 399) : safeStart + 399);
  const slice = lines
    .slice(safeStart - 1, safeEnd)
    .map((line, idx) => `${safeStart + idx}: ${line}`)
    .join("\n");
  const truncatedNote =
    safeEnd < lines.length
      ? `\n... (${lines.length - safeEnd} more lines; call read_file with startLine=${safeEnd + 1})`
      : "";
  return `${slice}${truncatedNote}`;
}

export function searchSafeRepoCode(
  repoRoot: string,
  query: string,
  subdir?: string,
  maxMatches = 30,
): string {
  const searchRoot = subdir?.trim()
    ? resolveSafeRepoPath(repoRoot, subdir)
    : path.resolve(repoRoot);
  if (!existsSync(searchRoot)) {
    return `Directory "${subdir ?? "."}" does not exist.`;
  }

  const normalizedRoot = path.resolve(repoRoot);
  const needle = query.toLowerCase();
  const matches: string[] = [];

  const walk = (dir: string, depth: number): void => {
    if (matches.length >= maxMatches || depth > 8) {
      return;
    }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= maxMatches) {
        return;
      }
      if (SKIP_DIRS.has(entry)) {
        continue;
      }
      const fullPath = path.join(dir, entry);
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (stat.isFile() && stat.size <= 256_000) {
        let content: string;
        try {
          content = readFileSync(fullPath, "utf8");
        } catch {
          continue;
        }
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            const rel = path.relative(normalizedRoot, fullPath).replace(/\\/g, "/");
            matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
            if (matches.length >= maxMatches) {
              return;
            }
          }
        }
      }
    }
  };

  walk(searchRoot, 0);
  return matches.length > 0 ? matches.join("\n") : `No matches found for "${query}".`;
}

function readGitDiff(repoRoot: string): string {
  try {
    const out = execFileSync("git", ["diff"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 2 * 1024 * 1024,
    });
    return out.trim() ? out.slice(0, 12_000) : "(no unstaged changes)";
  } catch (error) {
    return `Failed to read git diff: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export interface RunIterativeFixLoopOptions {
  repoRoot: string;
  finding: ReviewFinding;
  triage: TriageResult;
  stepProvider: FixLoopStepProvider;
  maxTurns?: number;
  dryRun?: boolean;
  validationRunner?: ValidationCommandRunner;
}

/**
 * Bounded edit -> allowlisted-validation -> retry loop for the Fix Agent inside
 * a checked-out target repository. Never executes arbitrary shell commands.
 */
export async function runIterativeFixLoop(
  options: RunIterativeFixLoopOptions,
): Promise<IterativeFixLoopResult> {
  const maxTurns = Math.max(1, Math.min(options.maxTurns ?? 5, 10));
  const dryRun = options.dryRun ?? false;
  const appliedFilesSet = new Set<string>();
  const history: FixLoopTurnRecord[] = [];
  let lastValidation: ValidationExecutionResult | undefined;
  let validatedAfterLastEdit = false;
  let activePreset: ValidationPreset = resolveValidationPreset(options.triage.validationPlan);
  let activePackagePath: string | undefined = options.triage.fixTarget ?? options.finding.path;

  for (let turn = 1; turn <= maxTurns; turn++) {
    const step = FixLoopStepResponseSchema.parse(
      await options.stepProvider({
        finding: options.finding,
        triage: options.triage,
        turn,
        maxTurns,
        history,
        appliedFiles: Array.from(appliedFilesSet),
        lastValidation,
      }),
    );

    if (step.validationPreset) {
      activePreset = resolveValidationPreset(step.validationPreset);
    }
    if (step.packagePath) {
      activePackagePath = step.packagePath;
    }

    const toolResults: FixToolExecutionRecord[] = [];

    for (const call of step.toolCalls ?? []) {
      try {
        if (call.tool === "read_file") {
          const slice = readSafeRepoFileSlice(
            options.repoRoot,
            call.path,
            call.startLine,
            call.endLine,
          );
          toolResults.push({ tool: "read_file", ok: true, output: slice });
        } else if (call.tool === "search_code") {
          const found = searchSafeRepoCode(options.repoRoot, call.query, call.subdir);
          toolResults.push({ tool: "search_code", ok: true, output: found });
        } else if (call.tool === "apply_edits") {
          const res = applyCodeEdits(options.repoRoot, call.edits as CodeEdit[], { dryRun });
          for (const file of res.appliedFiles) {
            appliedFilesSet.add(file);
          }
          validatedAfterLastEdit = false;
          toolResults.push({
            tool: "apply_edits",
            ok: true,
            output: `${dryRun ? "[DRY-RUN] Validated" : "Applied"} ${res.diffs.length} edit(s) across: ${res.appliedFiles.join(", ")}`,
          });
        } else if (call.tool === "run_validation") {
          activePreset = resolveValidationPreset(call.preset ?? activePreset);
          const pkgPath = call.packagePath ?? activePackagePath;
          const val = runAllowlistedValidation(
            options.repoRoot,
            activePreset,
            pkgPath,
            options.validationRunner,
          );
          lastValidation = val;
          validatedAfterLastEdit = val.ok;
          const output = val.ok
            ? `Validation PASSED (${val.preset}): ${val.commandsRun.join(" && ")}`
            : `Validation FAILED (exit ${val.exitCode}, ${val.preset}):\n${val.stderr || val.stdout}`;
          toolResults.push({ tool: "run_validation", ok: val.ok, output });
        } else if (call.tool === "get_git_diff") {
          toolResults.push({ tool: "get_git_diff", ok: true, output: readGitDiff(options.repoRoot) });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toolResults.push({ tool: call.tool, ok: false, output: `ERROR: ${message}` });
      }
    }

    history.push({
      turn,
      ...(step.thought ? { thought: step.thought } : {}),
      toolResults,
    });

    if (!step.canFixDirectly) {
      return {
        ok: false,
        status: "cannot_fix",
        turnsUsed: turn,
        appliedFiles: Array.from(appliedFilesSet),
        validationPreset: activePreset,
        lastValidation,
        summary: step.summary ?? "Fix Agent determined the issue cannot be fixed directly.",
        history,
      };
    }

    if (step.done) {
      if (appliedFilesSet.size === 0) {
        return {
          ok: false,
          status: "no_changes",
          turnsUsed: turn,
          appliedFiles: [],
          validationPreset: activePreset,
          lastValidation,
          summary: step.summary ?? "Fix Agent finished without applying any code edits.",
          history,
        };
      }

      if (dryRun) {
        return {
          ok: true,
          status: "validated",
          turnsUsed: turn,
          appliedFiles: Array.from(appliedFilesSet),
          validationPreset: activePreset,
          lastValidation,
          summary: step.summary ?? "Dry-run edits validated successfully.",
          prTitle: step.prTitle,
          prBody: step.prBody,
          history,
        };
      }

      // Always verify with allowlisted validation before declaring success.
      if (!validatedAfterLastEdit) {
        const val = runAllowlistedValidation(
          options.repoRoot,
          activePreset,
          activePackagePath,
          options.validationRunner,
        );
        lastValidation = val;
        validatedAfterLastEdit = val.ok;
        history[history.length - 1].toolResults.push({
          tool: "run_validation",
          ok: val.ok,
          output: val.ok
            ? `Final validation PASSED (${val.preset}): ${val.commandsRun.join(" && ")}`
            : `Final validation FAILED (exit ${val.exitCode}, ${val.preset}):\n${val.stderr || val.stdout}`,
        });
      }

      if (validatedAfterLastEdit) {
        return {
          ok: true,
          status: "validated",
          turnsUsed: turn,
          appliedFiles: Array.from(appliedFilesSet),
          validationPreset: activePreset,
          lastValidation,
          summary: step.summary ?? "Applied edits and passed allowlisted validation.",
          prTitle: step.prTitle,
          prBody: step.prBody,
          history,
        };
      }

      // Validation failed: continue loop if turns remain so the agent can inspect the error and self-correct.
      if (turn === maxTurns) {
        return {
          ok: false,
          status: "validation_failed",
          turnsUsed: turn,
          appliedFiles: Array.from(appliedFilesSet),
          validationPreset: activePreset,
          lastValidation,
          summary: `Validation failed after ${turn} turn(s): ${lastValidation?.stderr || lastValidation?.stdout || "unknown error"}`,
          history,
        };
      }
    }
  }

  return {
    ok: false,
    status: lastValidation && !lastValidation.ok ? "validation_failed" : "max_turns_reached",
    turnsUsed: maxTurns,
    appliedFiles: Array.from(appliedFilesSet),
    validationPreset: activePreset,
    lastValidation,
    summary: `Fix loop reached maxTurns (${maxTurns}) without a passing validated fix.`,
    history,
  };
}
