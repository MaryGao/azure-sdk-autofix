import { z } from "zod";
import { PullRequestSummary } from "./github.js";

export const SdkLanguageSchema = z.enum(["js", "go", "python"]);
export type SdkLanguage = z.infer<typeof SdkLanguageSchema>;

export interface SdkLanguageProfile {
  language: SdkLanguage;
  displayName: string;
  defaultMonitorRepo: string;
  defaultCodegenRepo: string;
  codegenIssuePrefix: string;
  defaultToolingLabels: string[];
  defaultCodegenLabels: string[];
  packageManifestFiles: string[];
  changelogFile: string;
  specBreakingApprovalLabels: string[];
  specBreakingRequiredLabels: string[];
  generatedCodePathPatterns: RegExp[];
  triageDomainNote: string;
  inferPackageDir(filePath?: string): string | undefined;
  isMgmtAutoPr(pr: Pick<PullRequestSummary, "author" | "title" | "labels">): boolean;
}

function isStandardAutoPr(
  pr: Pick<PullRequestSummary, "author" | "title" | "labels">,
): boolean {
  const isAutoPrAuthor =
    pr.author === "azure-sdk-automation[bot]" || pr.author === "app/azure-sdk-automation";
  const hasAutoPrTitle = pr.title.startsWith("[AutoPR ");
  const hasMgmtLabel = pr.labels.includes("Mgmt");
  return (isAutoPrAuthor || hasAutoPrTitle) && hasMgmtLabel;
}

export const SDK_LANGUAGE_PROFILES: Record<SdkLanguage, SdkLanguageProfile> = {
  js: {
    language: "js",
    displayName: "JavaScript / TypeScript",
    defaultMonitorRepo: "Azure/azure-sdk-for-js",
    defaultCodegenRepo: "Azure/typespec-azure",
    codegenIssuePrefix: "[typespec-ts]",
    defaultToolingLabels: ["Mgmt"],
    defaultCodegenLabels: ["emitter:typescript", "external:mgmt"],
    packageManifestFiles: ["package.json"],
    changelogFile: "CHANGELOG.md",
    specBreakingApprovalLabels: [
      "breakingchange-javascript-sdk-approved",
      "breakingchange-javascript-sdk-suppression-approved",
    ],
    specBreakingRequiredLabels: [
      "breakingchange-javascript-sdk",
      "breakingchange-javascript-sdk-suppression",
    ],
    generatedCodePathPatterns: [/\/src\/api\/.*context\.ts$/i, /\/src\/models\//i],
    triageDomainNote:
      "JS/TS management-plane SDK (Azure/azure-sdk-for-js, @azure-tools/typespec-ts / autorest.typescript, pnpm/npm).",
    inferPackageDir(filePath?: string): string | undefined {
      if (!filePath?.trim()) {
        return undefined;
      }
      const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
      const sdkMatch = normalized.match(/^(sdk\/[^/]+\/[^/]+)(?:\/|$)/);
      if (sdkMatch) {
        return sdkMatch[1];
      }
      const pkgMatch = normalized.match(/^(packages\/[^/]+)(?:\/|$)/);
      return pkgMatch ? pkgMatch[1] : undefined;
    },
    isMgmtAutoPr: isStandardAutoPr,
  },
  go: {
    language: "go",
    displayName: "Go",
    defaultMonitorRepo: "Azure/azure-sdk-for-go",
    defaultCodegenRepo: "Azure/typespec-azure",
    codegenIssuePrefix: "[typespec-go]",
    defaultToolingLabels: ["Mgmt"],
    defaultCodegenLabels: ["emitter:go", "external:mgmt"],
    packageManifestFiles: ["go.mod"],
    changelogFile: "CHANGELOG.md",
    specBreakingApprovalLabels: [
      "breakingchange-go-sdk-approved",
      "breakingchange-go-sdk-suppression-approved",
    ],
    specBreakingRequiredLabels: [
      "breakingchange-go-sdk",
      "breakingchange-go-sdk-suppression",
    ],
    generatedCodePathPatterns: [/zz_generated_.*\.go$/i, /_client\.go$/i, /models\.go$/i],
    triageDomainNote:
      "Go management-plane SDK (Azure/azure-sdk-for-go, @azure-tools/typespec-go / autorest.go, go build/test/vet).",
    inferPackageDir(filePath?: string): string | undefined {
      if (!filePath?.trim()) {
        return undefined;
      }
      const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
      // Go ARM packages live under sdk/resourcemanager/<service>/<armpkg>
      const armMatch = normalized.match(/^(sdk\/resourcemanager\/[^/]+\/[^/]+)(?:\/|$)/);
      if (armMatch) {
        return armMatch[1];
      }
      const sdkMatch = normalized.match(/^(sdk\/[^/]+\/[^/]+)(?:\/|$)/);
      return sdkMatch ? sdkMatch[1] : undefined;
    },
    isMgmtAutoPr: isStandardAutoPr,
  },
  python: {
    language: "python",
    displayName: "Python",
    defaultMonitorRepo: "Azure/azure-sdk-for-python",
    defaultCodegenRepo: "Azure/autorest.python",
    codegenIssuePrefix: "[typespec-python]",
    defaultToolingLabels: ["Mgmt"],
    defaultCodegenLabels: ["emitter:python", "external:mgmt"],
    packageManifestFiles: ["pyproject.toml", "setup.py"],
    changelogFile: "CHANGELOG.md",
    specBreakingApprovalLabels: [
      "breakingchange-python-sdk-approved",
      "breakingchange-python-sdk-suppression-approved",
    ],
    specBreakingRequiredLabels: [
      "breakingchange-python-sdk",
      "breakingchange-python-sdk-suppression",
    ],
    generatedCodePathPatterns: [/\/_operations\//i, /\/models\/_models_py3\.py$/i, /\/_serialization\.py$/i],
    triageDomainNote:
      "Python management-plane SDK (Azure/azure-sdk-for-python, @azure-tools/typespec-python / autorest.python, pytest/ruff).",
    inferPackageDir(filePath?: string): string | undefined {
      if (!filePath?.trim()) {
        return undefined;
      }
      const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
      const sdkMatch = normalized.match(/^(sdk\/[^/]+\/[^/]+)(?:\/|$)/);
      return sdkMatch ? sdkMatch[1] : undefined;
    },
    isMgmtAutoPr: isStandardAutoPr,
  },
};

export function inferLanguageFromRepo(repo?: string): SdkLanguage {
  const lower = (repo ?? "").toLowerCase();
  if (lower.includes("azure-sdk-for-go") || lower.endsWith("-go")) {
    return "go";
  }
  if (lower.includes("azure-sdk-for-python") || lower.endsWith("-python")) {
    return "python";
  }
  return "js";
}

export function getLanguageProfile(languageOrRepo?: string): SdkLanguageProfile {
  if (!languageOrRepo?.trim()) {
    return SDK_LANGUAGE_PROFILES.js;
  }
  const direct = SdkLanguageSchema.safeParse(languageOrRepo.trim().toLowerCase());
  if (direct.success) {
    return SDK_LANGUAGE_PROFILES[direct.data];
  }
  return SDK_LANGUAGE_PROFILES[inferLanguageFromRepo(languageOrRepo)];
}
