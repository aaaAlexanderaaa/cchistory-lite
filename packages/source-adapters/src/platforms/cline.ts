/**
 * Role: Platform adapter registration for Cline (VS Code / fork globalStorage
 * `saoudrizwan.claude-dev` and standalone CLI `$CLINE_DATA_DIR` / `~/.cline/data`).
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

export const clineAdapter: PlatformAdapter = {
  platform: "cline",
  supportTier: "experimental",
  sessionTargeting: "file",
  projectionBoundary: "source",
  getDefaultBaseDirCandidates: (options) => listClineFamilyDefaultBaseDirs("cline", options),
  getSourceRoots: (baseDir) => listClineFamilySourceRoots(baseDir),
  getSupplementalSourceRoots: (baseDir, options) => listClineFamilySupplementalRoots("cline", baseDir, options),
  matchesSourceFile: (filePath) => matchesClineFamilySourceFile(filePath),
  filterSourceFiles: (files) => selectClineFamilyPrimaryFiles(files),
  getCompanionEvidencePaths: (_baseDir, filePath) => listClineFamilyCompanionEvidencePaths("cline", filePath),
};
