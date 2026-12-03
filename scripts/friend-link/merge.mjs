import { DEPLOY_WORKFLOW_FILE } from './constants.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableMergeError(err) {
  if (!err) return false;
  if (err.status !== 405 && err.status !== 409) return false;
  const msg = String(err.message || '').toLowerCase();
  // GitHub briefly returns 405 while computing PR mergeability right after PR creation.
  return (
    msg.includes('not mergeable') ||
    msg.includes('mergeability') ||
    msg.includes('try again') ||
    msg.includes('base branch was modified')
  );
}

async function attemptMergeWithRetry(apiClient, pullNumber, options, { maxAttempts = 3, delayFn = sleep } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await apiClient.mergePull(pullNumber, options);
      return { ok: true, response: res };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts && isRetryableMergeError(err)) {
        await delayFn(attempt * 1500);
        continue;
      }
      return { ok: false, error: err };
    }
  }
  return { ok: false, error: lastError };
}

/**
 * Merges a validated PR with atomic `headSha` check (TOCTOU defense).
 *
 * Token strategy:
 * 1. If optional `mergeToken` (e.g. PAT) is provided, try it first. A PAT merge triggers
 *    `push` workflows (`deploy.yml`, `indexnow.yml`) natively.
 * 2. If `mergeToken` is absent or fails with 401/403 (e.g. expired PAT), gracefully fall back
 *    to `GITHUB_TOKEN`.
 * 3. When merged with `GITHUB_TOKEN`, GitHub suppresses downstream `push` events, so we explicitly
 *    dispatch `deploy.yml` via `workflow_dispatch` (requires `actions: write`).
 */
export async function mergeValidatedPullRequest({
  api,
  mergeToken = '',
  pullNumber,
  headSha,
  defaultBranch = 'main',
  commitTitle,
  commitMessage,
  deleteBranchRef = null,
  dispatchDeploy = true,
  logger = console,
  delayFn = sleep,
}) {
  const mergeOpts = {
    sha: headSha,
    mergeMethod: 'squash',
    commitTitle,
    commitMessage,
  };

  let mergedBy = null;
  let mergeResponse = null;
  let patError = null;

  if (mergeToken && mergeToken.trim()) {
    const patApi = api.withToken(mergeToken.trim());
    const patResult = await attemptMergeWithRetry(patApi, pullNumber, mergeOpts, { delayFn });
    if (patResult.ok) {
      mergedBy = 'pat';
      mergeResponse = patResult.response;
    } else {
      patError = patResult.error;
      logger.warn(
        `[merge] PAT merge failed for PR #${pullNumber} (status=${patError?.status ?? 'unknown'}): ${patError?.message}`,
      );
      // Only fall back to GITHUB_TOKEN on auth/permission errors; conflicts or SHA mismatches won't succeed either.
      if (patError?.status !== 401 && patError?.status !== 403) {
        return {
          merged: false,
          mergedBy: null,
          deployDispatched: false,
          error: patError?.message || String(patError),
          status: patError?.status,
        };
      }
    }
  }

  if (!mergedBy) {
    const tokenResult = await attemptMergeWithRetry(api, pullNumber, mergeOpts, { delayFn });
    if (tokenResult.ok) {
      mergedBy = 'github_token';
      mergeResponse = tokenResult.response;
    } else {
      const err = tokenResult.error;
      logger.error(
        `[merge] GITHUB_TOKEN merge failed for PR #${pullNumber} (status=${err?.status ?? 'unknown'}): ${err?.message}`,
      );
      return {
        merged: false,
        mergedBy: null,
        deployDispatched: false,
        error: err?.message || String(err),
        status: err?.status,
        patError: patError?.message || null,
      };
    }
  }

  // Clean up same-repo temporary branch (best effort).
  if (deleteBranchRef) {
    try {
      await api.deleteRef(`heads/${deleteBranchRef}`);
    } catch (err) {
      logger.warn(`[merge] Failed to delete branch ${deleteBranchRef}: ${err?.message || err}`);
    }
  }

  // Explicitly trigger deploy workflow when merged via GITHUB_TOKEN.
  let deployDispatched = false;
  let deployError = null;
  if (mergedBy === 'github_token' && dispatchDeploy) {
    try {
      await api.dispatchWorkflow(DEPLOY_WORKFLOW_FILE, defaultBranch);
      deployDispatched = true;
    } catch (err) {
      deployError = err?.message || String(err);
      logger.warn(`[merge] Failed to dispatch ${DEPLOY_WORKFLOW_FILE}: ${deployError}`);
    }
  }

  return {
    merged: true,
    mergedBy,
    sha: mergeResponse?.sha || null,
    deployDispatched,
    deployError,
  };
}
