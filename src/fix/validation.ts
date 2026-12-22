import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getLanguageProfile, SdkLanguage } from "../languages.js";
import { resolveSafeRepoPath } from "./patcher.js";

export const ValidationPresetSchema = z.enum([
  "build",
  "test",
  "build_and_test",
  "lint",
  "changelog_check",
]);

export type ValidationPreset = z.infer<typeof ValidationPresetSchema>;

export interface ValidationStep {
  label: string;
  command: string;
  args: string[];
  cwd: string;
}

export interface ValidationExecutionResult {
  ok: boolean;
  preset: ValidationPreset;
  packageDir: string;
  commandsRun: string[];
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ValidationCommandRunner = (step: ValidationStep) => {
  exitCode: number;
  stdout: string;
  stderr: string;
};

const SHELL_METACHAR_PATTERN = /[;&|`$<>\\!\n\r]/;

/**
 * Safely maps an optional preset name or free-text validation command from an
 * LLM into a strictly allowlisted ValidationPreset. Never returns raw shell text.
 */
export function resolveValidationPreset(raw?: string): ValidationPreset {
  if (!raw?.trim()) {
    return "build_and_test";
  }
  const trimmed = raw.trim().toLowerCase();
  const direct = ValidationPresetSchema.safeParse(trimmed);
  if (direct.success) {
    return direct.data;
  }

  const hasBuild = /\bbuild\b|\bcompileall\b/.test(trimmed);
  const hasTest = /\btest\b|\bpytest\b/.test(trimmed);
  const hasLint = /\blint\b|\bruff\b|\bvet\b/.test(trimmed);
  const hasChangelog = /\bchangelog\b/.test(trimmed);

  if (hasBuild && hasTest) {
    return "build_and_test";
  }
  if (hasChangelog) {
    return "changelog_check";
  }
  if (hasLint && !hasBuild && !hasTest) {
    return "lint";
  }
  if (hasTest && !hasBuild) {
    return "test";
  }
  if (hasBuild && !hasTest) {
    return "build";
  }
  return "build_and_test";
}

/**
 * Infers the nearest package directory (containing package.json, go.mod, or
 * pyproject.toml/setup.py) for a repo-relative file or directory path, ensuring
 * it stays strictly inside repoRoot.
 */
export function resolveSafePackageDir(
  repoRoot: string,
  packageOrFilePath?: string,
  language?: SdkLanguage,
): string {
  const normalizedRoot = path.resolve(repoRoot);
  if (!packageOrFilePath?.trim()) {
    return normalizedRoot;
  }
  const trimmed = packageOrFilePath.trim();
  if (SHELL_METACHAR_PATTERN.test(trimmed)) {
    throw new Error(`Unsafe package path "${packageOrFilePath}": contains disallowed characters.`);
  }

  const manifestFiles = language
    ? getLanguageProfile(language).packageManifestFiles
    : ["package.json", "go.mod", "pyproject.toml", "setup.py"];

  const resolved = resolveSafeRepoPath(normalizedRoot, trimmed);
  let current = resolved;

  while (current !== normalizedRoot && current.startsWith(normalizedRoot)) {
    if (manifestFiles.some((manifest) => existsSync(path.join(current, manifest)))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return normalizedRoot;
}

function detectLanguageInRepo(repoRoot: string, packageDir: string, explicit?: SdkLanguage): SdkLanguage {
  if (explicit) {
    return explicit;
  }
  if (existsSync(path.join(packageDir, "go.mod")) || existsSync(path.join(repoRoot, "go.mod"))) {
    return "go";
  }
  if (
    existsSync(path.join(packageDir, "pyproject.toml")) ||
    existsSync(path.join(packageDir, "setup.py"))
  ) {
    return "python";
  }
  return "js";
}

function detectPackageManager(repoRoot: string): "pnpm" | "npm" {
  if (existsSync(path.join(repoRoot, "pnpm-lock.yaml")) || existsSync(path.join(repoRoot, "pnpm-workspace.yaml"))) {
    return "pnpm";
  }
  return "npm";
}

function readPackageScripts(packageDir: string): Record<string, string> {
  const pkgJsonPath = path.join(packageDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    return parsed.scripts ?? {};
  } catch {
    return {};
  }
}

export function buildAllowlistedValidationSteps(
  repoRoot: string,
  preset: ValidationPreset,
  packageOrFilePath?: string,
  language?: SdkLanguage,
): { packageDir: string; language: SdkLanguage; steps: ValidationStep[] } {
  const normalizedRoot = path.resolve(repoRoot);
  const packageDir = resolveSafePackageDir(normalizedRoot, packageOrFilePath, language);
  const resolvedLanguage = detectLanguageInRepo(normalizedRoot, packageDir, language);

  if (resolvedLanguage === "go") {
    const goBuild: ValidationStep = {
      label: "go build ./...",
      command: "go",
      args: ["build", "./..."],
      cwd: packageDir,
    };
    const goTest: ValidationStep = {
      label: "go test ./...",
      command: "go",
      args: ["test", "./..."],
      cwd: packageDir,
    };
    const goVet: ValidationStep = {
      label: "go vet ./...",
      command: "go",
      args: ["vet", "./..."],
      cwd: packageDir,
    };
    if (preset === "build") {
      return { packageDir, language: "go", steps: [goBuild] };
    }
    if (preset === "test") {
      return { packageDir, language: "go", steps: [goTest] };
    }
    if (preset === "lint") {
      return { packageDir, language: "go", steps: [goVet] };
    }
    if (preset === "changelog_check") {
      return { packageDir, language: "go", steps: [goBuild] };
    }
    return { packageDir, language: "go", steps: [goBuild, goTest] };
  }

  if (resolvedLanguage === "python") {
    const pyCompile: ValidationStep = {
      label: "python -m compileall -q .",
      command: "python",
      args: ["-m", "compileall", "-q", "."],
      cwd: packageDir,
    };
    const pyTest: ValidationStep = {
      label: "pytest",
      command: "pytest",
      args: [],
      cwd: packageDir,
    };
    const pyLint: ValidationStep = {
      label: "ruff check .",
      command: "ruff",
      args: ["check", "."],
      cwd: packageDir,
    };
    if (preset === "build") {
      return { packageDir, language: "python", steps: [pyCompile] };
    }
    if (preset === "test") {
      return { packageDir, language: "python", steps: [pyTest] };
    }
    if (preset === "lint") {
      return { packageDir, language: "python", steps: [pyLint] };
    }
    if (preset === "changelog_check") {
      return { packageDir, language: "python", steps: [pyCompile] };
    }
    return { packageDir, language: "python", steps: [pyCompile, pyTest] };
  }

  const pm = detectPackageManager(normalizedRoot);
  const scripts = readPackageScripts(packageDir);

  const runScript = (scriptName: string): ValidationStep => ({
    label: `${pm} run ${scriptName}`,
    command: pm,
    args: ["run", scriptName],
    cwd: packageDir,
  });

  if (preset === "build") {
    return { packageDir, language: "js", steps: [runScript("build")] };
  }
  if (preset === "test") {
    const testScript = scripts["test:node"] ? "test:node" : "test";
    return { packageDir, language: "js", steps: [runScript(testScript)] };
  }
  if (preset === "lint") {
    const lintScript = scripts["lint"] ? "lint" : scripts["typecheck"] ? "typecheck" : "build";
    return { packageDir, language: "js", steps: [runScript(lintScript)] };
  }
  if (preset === "changelog_check") {
    const changelogScript = scripts["check-changelog"]
      ? "check-changelog"
      : scripts["build"]
        ? "build"
        : "test";
    return { packageDir, language: "js", steps: [runScript(changelogScript)] };
  }

  // build_and_test
  const testScript = scripts["test:node"] ? "test:node" : "test";
  return {
    packageDir,
    language: "js",
    steps: [runScript("build"), runScript(testScript)],
  };
}

function defaultCommandRunner(step: ValidationStep): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const executable =
    process.platform === "win32" && (step.command === "npm" || step.command === "pnpm")
      ? `${step.command}.cmd`
      : step.command;
  try {
    const stdout = execFileSync(executable, step.args, {
      cwd: step.cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 4 * 1024 * 1024,
      timeout: 300_000,
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as {
      status?: number;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      exitCode: typeof err.status === "number" ? err.status : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? "Validation command failed"),
    };
  }
}

export function runAllowlistedValidation(
  repoRoot: string,
  presetOrRaw: string | ValidationPreset | undefined,
  packageOrFilePath?: string,
  runner: ValidationCommandRunner = defaultCommandRunner,
  language?: SdkLanguage,
): ValidationExecutionResult {
  const preset = resolveValidationPreset(presetOrRaw);
  const { packageDir, steps } = buildAllowlistedValidationSteps(
    repoRoot,
    preset,
    packageOrFilePath,
    language,
  );

  const commandsRun: string[] = [];
  const stdoutParts: string[] = [];
  const stderrParts: string[] = [];

  for (const step of steps) {
    commandsRun.push(`${step.command} ${step.args.join(" ")}`);
    const result = runner(step);
    if (result.stdout) {
      stdoutParts.push(result.stdout);
    }
    if (result.stderr) {
      stderrParts.push(result.stderr);
    }
    if (result.exitCode !== 0) {
      return {
        ok: false,
        preset,
        packageDir,
        commandsRun,
        stdout: stdoutParts.join("\n").slice(-8000),
        stderr: stderrParts.join("\n").slice(-8000),
        exitCode: result.exitCode,
      };
    }
  }

  return {
    ok: true,
    preset,
    packageDir,
    commandsRun,
    stdout: stdoutParts.join("\n").slice(-8000),
    stderr: stderrParts.join("\n").slice(-8000),
    exitCode: 0,
  };
}
