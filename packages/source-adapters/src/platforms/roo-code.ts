/**
 * Role: Platform adapter registration for Roo Code (VS Code / fork globalStorage
 * `rooveterinaryinc.roo-cline` and CLI `~/.vscode-mock/global-storage`).
 * Out of scope: Task JSON reading and canonical projection (owned by `cline-family/`).
 */
import {
  listClineFamilyCompanionEvidencePaths,
  listClineFamilyDefaultBaseDirs,
  listClineFamilySourceRoots,
  listClineFamilySupplementalRoots,
  matchesClineFamilySourceFile,
  selectClineFamilyPrimaryFiles,
} from "./cline-family/roots.js";
import type { PlatformAdapter } from "./types.js";

export const rooCodeAdapter: PlatformAdapter = {
  platform: "roo_code",
  supportTier: "experimental",
  sessionTargeting: "file",
  projectionBoundary: "source",
  getDefaultBaseDirCandidates: (options) => listClineFamilyDefaultBaseDirs("roo_code", options),
  getSourceRoots: (baseDir) => listClineFamilySourceRoots(baseDir),
  getSupplementalSourceRoots: (baseDir, options) => listClineFamilySupplementalRoots("roo_code", baseDir, options),
  matchesSourceFile: (filePath) => matchesClineFamilySourceFile(filePath),
  filterSourceFiles: (files) => selectClineFamilyPrimaryFiles(files),
  getCompanionEvidencePaths: (_baseDir, filePath) => listClineFamilyCompanionEvidencePaths("roo_code", filePath),
};
