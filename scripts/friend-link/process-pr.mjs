import {
  DEFAULT_SITE_URL,
  FRIENDS_DIR,
  FRIENDS_DIR_NAME,
  LABELS,
  RECHECK_COMMAND_RE,
  TRUSTED_ASSOCIATIONS,
} from './constants.mjs';
import { mergeValidatedPullRequest } from './merge.mjs';
import {
  computeValidationLabels,
  extractLastFingerprint,
  renderPrBlockedComment,
  renderPrValidationComment,
} from './messages.mjs';
import {
  computeFingerprint,
  decodeRepoPath,
  isDirectFriendJsonPath,
  parseJsonText,
  validateFriendEntry,
} from './validator.mjs';

/**
 * Evaluates hard security gates before allowing automatic merge of a PR.
 * Prevents supply-chain abuse (piggybacking non-friend files) and tampering with existing friend entries.
 */
export function evaluateAutoMergeGate({
  pr,
  outsideFiles,
  removedFriendFiles,
  invalidFriendFiles,
  activeFriendFiles,
  allPassed,
}) {
  if (!allPassed) {
    return { allowed: false, reason: 'One or more validation checks failed.' };
  }
  if (pr.state !== 'open') {
    return { allowed: false, reason: `PR is not open (state: ${pr.state}).` };
  }
  if (pr.draft) {
    return { allowed: false, reason: 'PR is marked as Draft.' };
  }
  if (outsideFiles.length > 0) {
    return {
      allowed: false,
      reason: `PR modifies file(s) outside \`${FRIENDS_DIR}\`: ${outsideFiles.map((p) => `\`${p}\``).join(', ')}.`,
    };
  }
  if (removedFriendFiles.length > 0) {
    return { allowed: false, reason: 'PR deletes friend link file(s).' };
  }
  if (invalidFriendFiles.length > 0) {
    return { allowed: false, reason: 'PR contains invalid friend link file path(s).' };
  }
  if (activeFriendFiles.length !== 1) {
    return {
      allowed: false,
      reason: `PR touches ${activeFriendFiles.length} friend files (auto-merge only applies to single-file additions).`,
    };
  }
  if (activeFriendFiles[0].status !== 'added') {
    return {
      allowed: false,
      reason: `PR modifies an existing friend file (\`${activeFriendFiles[0].path}\`, status: ${activeFriendFiles[0].status}). Maintainer review is required to prevent unauthorized edits.`,
    };
  }
  return { allowed: true, reason: null };
}

async function readHeadFile(api, pr, filePath) {
  const headSha = pr.head.sha;
  const headOwner = pr.head.repo?.owner?.login;
  const headRepo = pr.head.repo?.name;

  if (headOwner && headRepo) {
    try {
      return await api.getTextFile(filePath, { ref: headSha, owner: headOwner, repo: headRepo });
    } catch (err) {
      // Fall back to base repo ref if fork is inaccessible/deleted.
      if (err?.status !== 404) throw err;
    }
  }
  return api.getTextFile(filePath, { ref: headSha });
}

async function loadExistingFriendsForPr(api, baseSha, changedMap, renamedFromPaths = new Set()) {
  let list = [];
  try {
    const res = await api.getContent(FRIENDS_DIR_NAME, { ref: baseSha });
    if (Array.isArray(res)) list = res;
  } catch (err) {
    if (err?.status !== 404) throw err;
  }

  const entries = [];
  const seenPaths = new Set();

  for (const item of list) {
    if (item.type !== 'file' || !item.name.toLowerCase().endsWith('.json')) continue;
    const p = decodeRepoPath(item.path);
    if (renamedFromPaths.has(p)) continue;
    seenPaths.add(p);
    if (changedMap.has(p)) {
      const parsed = changedMap.get(p);
      if (parsed) entries.push({ path: p, data: parsed });
      continue;
    }
    try {
      const { content } = await api.getTextFile(p, { ref: baseSha });
      const data = parseJsonText(content);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        entries.push({ path: p, data });
      }
    } catch {
      // Pre-existing malformed files are handled by `verify-content`.
    }
  }

  // Also include newly added files in this PR so multi-file PRs detect intra-PR duplicates.
  for (const [p, data] of changedMap.entries()) {
    if (!seenPaths.has(p) && data && typeof data === 'object' && !Array.isArray(data)) {
      entries.push({ path: p, data });
    }
  }

  return entries;
}

async function resolvePullNumberFromWorkflowRun(api, workflowRun, logger) {
  const expectedSha = workflowRun?.head_sha || '';

  // 1. Same-repo PRs are attached directly to `workflow_run.pull_requests`.
  const directNumber = workflowRun?.pull_requests?.[0]?.number;
  if (directNumber) {
    return { pullNumber: directNumber, expectedSha };
  }

  // 2. Fork PRs leave `workflow_run.pull_requests` empty; locate via head owner/branch + head_sha.
  const headOwner = workflowRun?.head_repository?.owner?.login;
  const headBranch = workflowRun?.head_branch;
  if (headOwner && headBranch) {
    const candidates = await api.listPulls({ head: `${headOwner}:${headBranch}`, state: 'open' });
    const exact = candidates.find((p) => !expectedSha || p.head?.sha === expectedSha);
    if (exact) return { pullNumber: exact.number, expectedSha };
  }

  // 3. Fallback scan of open PRs matching the trusted platform-provided `head_sha`.
  if (expectedSha) {
    const openPulls = await api.listPulls({ state: 'open' });
    const matched = openPulls.find((p) => p.head?.sha === expectedSha);
    if (matched) return { pullNumber: matched.number, expectedSha };
  }

  logger.info(`[pr] Could not resolve an open PR for workflow_run head_sha=${expectedSha}. Skipping.`);
  return { pullNumber: null, expectedSha };
}

/**
 * Processes a friend-link Pull Request event (`workflow_run`, `pull_request_target`, or `issue_comment` `/recheck`).
 */
export async function processFriendLinkPr({
  api,
  eventName,
  payload,
  siteBase = DEFAULT_SITE_URL,
  mergeToken = '',
  runUrl = '',
  fetchImpl = globalThis.fetch,
  logger = console,
}) {
  const isRecheck = eventName === 'issue_comment';
  let pullNumber = null;
  let expectedHeadSha = null;

  if (isRecheck) {
    const issue = payload?.issue;
    const comment = payload?.comment;
    if (!issue?.pull_request || !comment) {
      return { action: 'skipped', reason: 'not_pr_comment' };
    }
    if (comment.user?.type === 'Bot') {
      return { action: 'skipped', reason: 'bot_comment' };
    }
    if (!RECHECK_COMMAND_RE.test(String(comment.body || '').trim())) {
      return { action: 'skipped', reason: 'not_recheck_command' };
    }
    const isAuthor = comment.user?.id && comment.user.id === issue.user?.id;
    const isTrusted = TRUSTED_ASSOCIATIONS.has(comment.author_association);
    if (!isAuthor && !isTrusted) {
      logger.info(`[pr #${issue.number}] Ignoring /recheck from non-author user ${comment.user?.login}`);
      return { action: 'skipped', reason: 'unauthorized_recheck' };
    }
    pullNumber = issue.number;
  } else if (eventName === 'workflow_run') {
    const resolved = await resolvePullNumberFromWorkflowRun(api, payload?.workflow_run, logger);
    pullNumber = resolved.pullNumber;
    expectedHeadSha = resolved.expectedSha || null;
  } else {
    pullNumber = payload?.pull_request?.number;
  }

  if (!pullNumber) {
    logger.info('[pr] No pull_request number in payload. Skipping.');
    return { action: 'skipped', reason: 'no_pr' };
  }

  // Always fetch fresh PR metadata from API so headSha and state are authoritative.
  const pr = await api.getPull(pullNumber);
  if (pr.state !== 'open') {
    logger.info(`[pr #${pullNumber}] PR is ${pr.state}. Skipping.`);
    return { action: 'skipped', reason: 'pr_not_open' };
  }

  // Security & freshness guard for `workflow_run`: skip stale runs if a newer commit was pushed.
  if (expectedHeadSha && pr.head?.sha && pr.head.sha !== expectedHeadSha) {
    logger.info(
      `[pr #${pullNumber}] Stale workflow_run head_sha=${expectedHeadSha} (current=${pr.head.sha}). Skipping.`,
    );
    return { action: 'skipped', reason: 'stale_head_sha' };
  }

  const rawFiles = await api.listPullFiles(pullNumber);
  const files = rawFiles.map((f) => ({
    ...f,
    path: decodeRepoPath(f.filename),
    previousPath: f.previous_filename ? decodeRepoPath(f.previous_filename) : null,
  }));

  const friendTouched = files.filter((f) => f.path.startsWith(FRIENDS_DIR));
  if (friendTouched.length === 0) {
    logger.info(`[pr #${pullNumber}] No ${FRIENDS_DIR} changes detected. Skipping.`);
    return { action: 'skipped', reason: 'no_friend_changes' };
  }

  if (isRecheck && payload.comment?.id) {
    await api.createCommentReaction(payload.comment.id, 'eyes');
  }

  const outsideFiles = files.filter((f) => !f.path.startsWith(FRIENDS_DIR)).map((f) => f.path);
  const removedFriendFiles = friendTouched.filter((f) => f.status === 'removed').map((f) => f.path);
  const nonRemovedFriendFiles = friendTouched.filter((f) => f.status !== 'removed');
  const invalidFriendFiles = nonRemovedFriendFiles
    .filter((f) => !isDirectFriendJsonPath(f.path))
    .map((f) => f.path);
  const activeFriendFiles = nonRemovedFriendFiles.filter((f) => isDirectFriendJsonPath(f.path));

  // Ensure the PR carries the `friend-link` label as soon as it touches content/friends/.
  await api.syncLabels(pullNumber, { add: [LABELS.FRIEND], remove: [] });

  const fingerprint = computeFingerprint({ pullNumber, headSha: pr.head.sha });
  if (!isRecheck) {
    const comments = await api.listIssueComments(pullNumber);
    const lastFp = extractLastFingerprint(comments);
    if (lastFp === fingerprint) {
      logger.info(`[pr #${pullNumber}] Head commit ${pr.head.sha} already validated. Skipping.`);
      return { action: 'skipped', reason: 'duplicate_fingerprint' };
    }
  }

  if (removedFriendFiles.length > 0) {
    const comment = renderPrBlockedComment({
      title: 'Friend link deletion detected',
      details: [
        'Friend link data files cannot be automatically deleted:',
        '',
        ...removedFriendFiles.map((p) => `- \`${p}\``),
        '',
        'Please restore the file(s), or explain the reason and wait for manual review by the maintainer.',
      ],
      runUrl,
      fingerprint,
    });
    await api.createIssueComment(pullNumber, comment);
    return { action: 'blocked', reason: 'removed_files' };
  }

  if (invalidFriendFiles.length > 0) {
    const comment = renderPrBlockedComment({
      title: `Invalid file path(s) inside \`${FRIENDS_DIR}\``,
      details: [
        `Only direct \`*.json\` files under \`${FRIENDS_DIR}\` are allowed:`,
        '',
        ...invalidFriendFiles.map((p) => `- \`${p}\``),
      ],
      runUrl,
      fingerprint,
    });
    await api.createIssueComment(pullNumber, comment);
    return { action: 'blocked', reason: 'invalid_paths' };
  }

  if (activeFriendFiles.length === 0) {
    return { action: 'skipped', reason: 'no_active_friend_files' };
  }

  // Parse every modified/added friend JSON file from the PR head.
  const parseErrors = [];
  const parsedMap = new Map();

  for (const file of activeFriendFiles) {
    try {
      const { content } = await readHeadFile(api, pr, file.path);
      const parsed = parseJsonText(content);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        parseErrors.push(`- \`${file.path}\`: Must be a single JSON object (not an array).`);
        continue;
      }
      parsedMap.set(file.path, parsed);
    } catch (err) {
      parseErrors.push(`- \`${file.path}\`: Failed to parse JSON (${err?.message || err}).`);
    }
  }

  if (parseErrors.length > 0) {
    const comment = renderPrBlockedComment({
      title: 'Friend link JSON parsing failed',
      details: parseErrors,
      runUrl,
      fingerprint,
    });
    await api.createIssueComment(pullNumber, comment);
    return { action: 'validation_failed', reason: 'json_parse_error' };
  }

  const renamedFromPaths = new Set(
    activeFriendFiles.filter((f) => f.status === 'renamed' && f.previousPath).map((f) => f.previousPath),
  );
  const existingEntries = await loadExistingFriendsForPr(api, pr.base.sha, parsedMap, renamedFromPaths);

  // Detect case-insensitive filename collisions across content/friends/ (breaks macOS/Windows clones).
  const caseCollisions = [];
  const lowerPathOwner = new Map();
  for (const entry of existingEntries) {
    const key = entry.path.toLowerCase();
    const prev = lowerPathOwner.get(key);
    if (prev && prev !== entry.path) {
      caseCollisions.push(`- \`${entry.path}\` conflicts with existing file \`${prev}\` (case-insensitive filename collision).`);
    } else {
      lowerPathOwner.set(key, entry.path);
    }
  }
  if (caseCollisions.length > 0) {
    const comment = renderPrBlockedComment({
      title: 'Case-insensitive filename collision detected',
      details: caseCollisions,
      runUrl,
      fingerprint,
    });
    await api.createIssueComment(pullNumber, comment);
    return { action: 'blocked', reason: 'case_collision' };
  }

  // Validate every added/modified friend entry thoroughly.
  const entryResults = [];
  for (const file of activeFriendFiles) {
    const data = parsedMap.get(file.path);
    const result = await validateFriendEntry(data, {
      siteBase,
      existingEntries,
      currentPath: file.path,
      fetchImpl,
    });
    entryResults.push({ path: file.path, status: file.status, result });
  }

  const allPassed = entryResults.every((item) => item.result.passed);
  const labelPlan = computeValidationLabels(entryResults.map((item) => item.result));
  await api.syncLabels(pullNumber, labelPlan);

  // Normalize PR title when this is a pure single-friend PR and `name` is valid.
  const primaryName = entryResults[0]?.result?.normalized?.name;
  if (outsideFiles.length === 0 && activeFriendFiles.length === 1 && primaryName) {
    const expectedTitle = `friend: ${primaryName}`;
    if (pr.title !== expectedTitle) {
      try {
        await api.updatePull(pullNumber, { title: expectedTitle });
      } catch (err) {
        logger.warn(`[pr #${pullNumber}] Failed to normalize title: ${err?.message || err}`);
      }
    }
  }

  const autoMergeGate = evaluateAutoMergeGate({
    pr,
    outsideFiles,
    removedFriendFiles,
    invalidFriendFiles,
    activeFriendFiles,
    allPassed,
  });

  let mergeResult = null;
  if (autoMergeGate.allowed) {
    const isSameRepoBranch =
      pr.head.repo?.owner?.login?.toLowerCase() === api.owner.toLowerCase() &&
      pr.head.repo?.name?.toLowerCase() === api.repo.toLowerCase() &&
      pr.head.ref !== pr.base.ref;

    mergeResult = await mergeValidatedPullRequest({
      api,
      mergeToken,
      pullNumber,
      headSha: pr.head.sha,
      defaultBranch: pr.base.ref || 'main',
      commitTitle: `feat(friends): add ${primaryName || activeFriendFiles[0].path} (#${pullNumber})`,
      deleteBranchRef: isSameRepoBranch ? pr.head.ref : null,
      logger,
    });
  }

  const comment = renderPrValidationComment({
    entries: entryResults,
    allPassed,
    autoMergeGate,
    mergeResult,
    siteBase,
    runUrl,
    fingerprint,
  });
  await api.createIssueComment(pullNumber, comment);

  if (!allPassed) {
    logger.info(`[pr #${pullNumber}] Validation failed.`);
    return { action: 'validation_failed', entries: entryResults };
  }
  if (mergeResult?.merged) {
    logger.info(`[pr #${pullNumber}] Validation passed and auto-merged.`);
    return { action: 'merged', entries: entryResults, mergeResult };
  }
  logger.info(`[pr #${pullNumber}] Validation passed; awaiting manual merge.`);
  return { action: 'passed_manual_merge', entries: entryResults, autoMergeGate, mergeResult };
}
