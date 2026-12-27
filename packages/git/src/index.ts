/**
 * @vibe-validate/git
 *
 * Git utilities for vibe-validate - deterministic tree hash calculation,
 * branch synchronization, and post-merge cleanup.
 *
 * @packageDocumentation
 */

// Branded types for git objects (compile-time safety)
export type { TreeHash, CommitSha, NotesRef, SubmoduleMap, TreeHashResult } from './types.js';

// Tree hash calculation (deterministic, content-based)
export {
  getGitTreeHash,
  getHeadTreeHash,
  hasWorkingTreeChanges
} from './tree-hash.js';

// Per-path tree snapshot for a caller-supplied directory
export {
  getGitTreeSnapshot,
  GIT_MODE_SYMLINK,
  GIT_MODE_GITLINK,
  type GitTreeEntry,
  type GitTreeSnapshot,
  type GitTreeSnapshotOptions
} from './tree-snapshot.js';

// Git environment hazard handling (recursive-git / pre-commit-hook safety)
export {
  stripGitEnv
} from './git-env.js';
export {
  projectGitEnv
} from './top-level.js';

// Branch sync checking (safe, no auto-merge)
export {
  BranchSyncChecker,
  checkBranchSync,
  type SyncCheckResult,
  type SyncCheckOptions
} from './branch-sync.js';

// Post-merge cleanup (delete merged branches)
export {
  PostPRMergeCleanup,
  cleanupMergedBranches,
  type CleanupResult,
  type CleanupOptions
} from './post-merge-cleanup.js';

// Cache key encoding for run command
export {
  encodeRunCacheKey
} from './cache-key.js';

// YAML output detection
export {
  extractYamlContent,
  extractYamlWithPreamble
} from './yaml-detection.js';

// Git command utilities (standardized rev-parse operations)
export {
  isGitRepository,
  getGitDir,
  getRepositoryRoot,
  getCurrentBranch,
  getRemoteUrl,
  getHeadCommitSha,
  getHeadTreeSha,
  verifyRef,
  verifyRefOrThrow,
  hasNotesRef,
  isMergeInProgress,
  isRebaseInProgress,
  getDiffStats,
  getCommitCount,
  getNotesRefs
} from './git-commands.js';

// Secure git command execution (low-level - use high-level APIs when possible)
export {
  executeGitCommand,
  execGitCommand,
  tryGitCommand,
  validateGitRef,
  validateNotesRef,
  validateTreeHash,
  type GitExecutionOptions,
  type GitExecutionResult,
  type GitBinaryExecutionOptions,
  type GitBinaryExecutionResult
} from './git-executor.js';

// Git notes operations (high-level abstraction)
export {
  addNote,
  readNote,
  removeNote,
  listNoteObjects,
  hasNote,
  listNotesRefs,
  removeNotesRefs,
  getNotesRefSha,
  mergeReplace,
  mergeAppendRuns,
} from './git-notes.js';
export type { NoteMergeStrategy } from './git-notes.js';

// Verdict ledger plumbing (refs/vibe-validate/ledger, compare-and-swap writes)
export {
  LEDGER_REF,
  LEDGER_NOTE_MAX_BYTES,
  LedgerObjectMissingError,
  notePath,
  readLedgerNote,
  openLedgerSession,
  readLedgerObjects,
  hashObject,
  mkTree,
  commitTree,
  updateRefCas,
  deleteRefCas,
  listRefs,
  deleteRefsTransaction,
  lsTreeNames,
  diffNameOnly,
  revParseDisplay,
  refLockFiles,
  type NoteRead,
  type BlobRead,
  type TreeEntry,
  type LedgerTipRead,
  type LedgerSession
} from './ledger-plumbing.js';

// Git staging detection (prevent partially staged files in pre-commit)
export {
  readCommit,
  type Commit
} from './staging.js';

// Git tracking branch detection (check if current branch diverges from remote)
export {
  getTrackingDivergence,
  getUpstreamRef,
  isCurrentBranchBehindTracking,
  type TrackingDivergence,
  type UpstreamRef
} from './tracking-branch.js';

// Targeted remote ref fetching (refresh only the refs a check depends on)
export {
  fetchRemoteRefs,
  refKey,
  type RemoteRef,
  type FetchOutcome
} from './fetch-refs.js';

// GitHub CLI commands (centralized gh command execution)
export {
  fetchPRDetails,
  fetchPRChecks,
  getCurrentPR,
  listPullRequests,
  fetchRunLogs,
  fetchRunDetails,
  fetchRunJobs,
  listWorkflowRuns,
  type GitHubPullRequest,
  type GitHubRun,
  type GitHubJob
} from './gh-commands.js';

// Branch cleanup analysis (identify safe-to-delete branches)
export {
  detectDefaultBranch,
  isProtectedBranch,
  isAutoDeleteSafe,
  needsReview,
  shouldShowBranch,
  gatherBranchGitFacts,
  setupCleanupContext,
  parseRemoteTracking,
  getUnpushedCommitCount,
  detectMergeMethod,
  fetchPRDataForBranches,
  enrichWithGitHubData,
  cleanupBranches,
  type RemoteStatus,
  type BranchGitFacts,
  type BranchGitHubFacts,
  type BranchAssessment,
  type BranchAnalysis,
  type CleanupContext
} from './branch-cleanup.js';

// Re-export CleanupResult from new branch-cleanup as BranchCleanupResult to avoid conflict
export type { CleanupResult as BranchCleanupResult } from './branch-cleanup.js';

// Test helpers (centralized git operations for test setup and verification)
export {
  initTestRepo,
  configTestUser,
  configTestSubmoduleProtocol,
  stageTestFiles,
  commitTestChanges,
  getTestTreeHash,
  getTestCommitHash,
  readTestNote,
  setupTestRepoWithCommit,
  registerTestSubmodule,
  initTestSubmodules,
  addTestSubmodule
} from './test-helpers.js';
