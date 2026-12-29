/**
 * Smart Branch Sync Checker
 *
 * Safely checks if the current branch is behind a remote branch without auto-merging.
 * Provides clear status reporting and next-step instructions.
 *
 * Key safety features:
 * - Never auto-merges (preserves conflict visibility)
 * - Clear exit codes for CI/agent integration
 * - Explicit instructions when manual intervention needed
 * - Cross-platform compatibility
 */

import { executeGitCommand } from './git-executor.js';

export interface SyncCheckResult {
  isUpToDate: boolean;
  behindBy: number;
  currentBranch: string;
  hasRemote: boolean;
  error?: string;
}

// Type for git command executor (allows dependency injection for testing)
export type GitExecutor = (_args: string[]) => Promise<{ stdout: string; stderr: string }>;

export interface SyncCheckOptions {
  remoteBranch?: string;  // Default: 'origin/main'
  gitExecutor?: GitExecutor;  // Inject custom executor for testing
  /**
   * Skip the internal `git fetch` before comparing (default: false).
   *
   * Set this when the caller has already refreshed the ref. `pre-commit` does
   * one combined fetch covering both of its sync guards, so re-fetching here
   * would be a second network round-trip for refs already up to date.
   *
   * The comparison itself is unchanged — with a stale ref it simply answers
   * from stale data, so only set this when the ref really was just fetched.
   */
  skipFetch?: boolean;
}

/**
 * Adapt centralized git-executor to the async GitExecutor interface
 *
 * Uses the centralized git command execution from git-executor.ts,
 * wrapping it in a Promise to maintain compatibility with the async
 * GitExecutor interface used for dependency injection in tests.
 *
 * @param args - Git command arguments (e.g., ['rev-parse', '--verify', 'origin/main'])
 * @returns Promise resolving to stdout and stderr
 */
function execGit(args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = executeGitCommand(args, { ignoreErrors: false });
    return Promise.resolve({
      stdout: result.stdout,
      stderr: result.stderr,
    });
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Branch Sync Checker
 *
 * Checks if current branch is behind a remote branch
 */
export class BranchSyncChecker {
  private readonly remoteBranch: string;
  private readonly gitExecutor: GitExecutor;
  private readonly skipFetch: boolean;

  constructor(options: SyncCheckOptions = {}) {
    this.remoteBranch = options.remoteBranch ?? 'origin/main';
    this.gitExecutor = options.gitExecutor ?? execGit;
    this.skipFetch = options.skipFetch ?? false;
  }

  /**
   * Check if the current branch is synchronized with remote branch
   *
   * @returns Promise resolving to sync status information
   */
  async checkSync(): Promise<SyncCheckResult> {
    try {
      // Get current branch name
      const currentBranch = await this.getCurrentBranch();

      // Check if remote branch exists
      const hasRemote = await this.hasRemoteBranch();
      if (!hasRemote) {
        return {
          isUpToDate: true,
          behindBy: 0,
          currentBranch,
          hasRemote: false,
          error: `No remote branch ${this.remoteBranch} found`
        };
      }

      // Fetch latest from remote (unless the caller already did)
      if (!this.skipFetch) {
        await this.fetchRemote();
      }

      // Check how many commits behind
      const behindBy = await this.getCommitsBehind();

      return {
        isUpToDate: behindBy === 0,
        behindBy,
        currentBranch,
        hasRemote: true
      };

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        isUpToDate: false,
        behindBy: -1,
        currentBranch: 'unknown',
        hasRemote: false,
        error: errorMessage
      };
    }
  }

  private async getCurrentBranch(): Promise<string> {
    try {
      // Not `--abbrev-ref`: it answers `heads/<name>` when a tag has the name, too
      const { stdout } = await this.gitExecutor(['rev-parse', '--symbolic-full-name', 'HEAD']);
      return stdout.trim().replace(/^refs\/heads\//, '');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Not in a git repository or unable to determine current branch: ${errorMessage}`);
    }
  }

  private async hasRemoteBranch(): Promise<boolean> {
    try {
      await this.gitExecutor(['rev-parse', '--verify', this.remoteBranch]);
      return true;
    } catch {
      // Expected when remote branch doesn't exist
      return false;
    }
  }

  private async fetchRemote(): Promise<void> {
    try {
      // Split on the FIRST separator only: remote names cannot contain '/',
      // but branch names routinely do. A naive split turned
      // `origin/release/2.0` into `git fetch origin release`, which fails.
      const separatorIndex = this.remoteBranch.indexOf('/');
      const remote = this.remoteBranch.slice(0, separatorIndex);
      const branch = this.remoteBranch.slice(separatorIndex + 1);
      await this.gitExecutor(['fetch', '--quiet', remote, branch]);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to fetch from ${this.remoteBranch}: ${errorMessage}`);
    }
  }

  private async getCommitsBehind(): Promise<number> {
    try {
      const { stdout } = await this.gitExecutor(['rev-list', '--count', `HEAD..${this.remoteBranch}`]);
      const count = Number.parseInt(stdout.trim(), 10);
      return Number.isNaN(count) ? 0 : count;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to check commits behind: ${errorMessage}`);
    }
  }

  /**
   * Get appropriate exit code based on sync result
   *
   * @param result - The sync check result
   * @returns Exit code (0=success, 1=needs merge, 2=error)
   */
  getExitCode(result: SyncCheckResult): number {
    if (result.error) return 2; // Error condition
    if (!result.hasRemote) return 0; // No remote, consider OK
    return result.isUpToDate ? 0 : 1; // 0 = up to date, 1 = needs merge
  }
}

/**
 * Convenience function for quick sync checking
 *
 * @param options - Sync check options
 * @returns Sync check result
 */
export async function checkBranchSync(options: SyncCheckOptions = {}): Promise<SyncCheckResult> {
  const checker = new BranchSyncChecker(options);
  return checker.checkSync();
}
