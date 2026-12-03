import {
  DEFAULT_SITE_URL,
  FRIENDS_DIR,
  FRIENDS_DIR_NAME,
  LABELS,
  RECHECK_COMMAND_RE,
  TRUSTED_ASSOCIATIONS,
} from './constants.mjs';
import {
  computeValidationLabels,
  extractLastFingerprint,
  renderGeneratedPrBody,
  renderIssueFailedComment,
  renderIssueFallbackComment,
  renderIssuePrReadyComment,
} from './messages.mjs';
import {
  computeFingerprint,
  decodeRepoPath,
  detectIssueLanguage,
  extractIssueFriendData,
  formatFriendJson,
  parseJsonText,
  sanitizeFileStem,
  validateFriendEntry,
} from './validator.mjs';

/**
 * Loads all existing friend JSON files from the repository at `ref`.
 */
export async function loadExistingFriendsFromRepo(api, ref) {
  let list;
  try {
    list = await api.getContent(FRIENDS_DIR_NAME, { ref });
  } catch (err) {
    if (err?.status === 404) return { entries: [], fileNames: new Set() };
    throw err;
  }
  if (!Array.isArray(list)) return { entries: [], fileNames: new Set() };

  const jsonFiles = list
    .filter((item) => item.type === 'file' && item.name.toLowerCase().endsWith('.json'))
    .map((item) => ({ path: decodeRepoPath(item.path), name: decodeRepoPath(item.name) }));

  const fileNames = new Set(jsonFiles.map((f) => f.name.toLowerCase()));
  const entries = [];

  for (const file of jsonFiles) {
    try {
      const { content } = await api.getTextFile(file.path, { ref });
      const data = parseJsonText(content);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        entries.push({ path: file.path, data });
      }
    } catch {
      // Malformed pre-existing files are surfaced by `verify-content`, do not block unrelated applicants.
    }
  }

  return { entries, fileNames };
}

/**
 * Picks a non-colliding `content/friends/<name>.json` path.
 * Never silently overwrites an unrelated existing friend file.
 */
export function resolveUniqueFriendFilePath(siteName, issueNumber, existingFileNames) {
  const stem = sanitizeFileStem(siteName, `friend_${issueNumber}`);
  const preferred = `${stem}.json`;
  if (!existingFileNames.has(preferred.toLowerCase())) {
    return `${FRIENDS_DIR}${preferred}`;
  }
  const withIssue = `${stem}-${issueNumber}.json`;
  if (!existingFileNames.has(withIssue.toLowerCase())) {
    return `${FRIENDS_DIR}${withIssue}`;
  }
  const suffix = computeFingerprint({ siteName, issueNumber, salt: existingFileNames.size }).slice(0, 6);
  return `${FRIENDS_DIR}${stem}-${issueNumber}-${suffix}.json`;
}

/**
 * Processes a friend-link Issue event (`issues: opened|edited|labeled` or `issue_comment: /recheck`).
 * Runs full automated validation first; only creates/updates a PR once all checks pass,
 * leaving final review and merge to the site owner.
 */
export async function processFriendLinkIssue({
  api,
  eventName,
  payload,
  siteBase = DEFAULT_SITE_URL,
  runUrl = '',
  fetchImpl = globalThis.fetch,
  logger = console,
}) {
  const issuePayload = payload?.issue;
  if (!issuePayload?.number) {
    logger.info('[issue] No issue in event payload. Skipping.');
    return { action: 'skipped', reason: 'no_issue' };
  }

  if (issuePayload.pull_request) {
    logger.info('[issue] Event belongs to a Pull Request, not an Issue. Skipping.');
    return { action: 'skipped', reason: 'is_pull_request' };
  }

  const issueNumber = issuePayload.number;
  const isRecheck = eventName === 'issue_comment';

  if (isRecheck) {
    const comment = payload.comment;
    if (!comment || comment.user?.type === 'Bot') {
      return { action: 'skipped', reason: 'bot_comment' };
    }
    if (!RECHECK_COMMAND_RE.test(String(comment.body || '').trim())) {
      return { action: 'skipped', reason: 'not_recheck_command' };
    }
    const isAuthor = comment.user?.id && comment.user.id === issuePayload.user?.id;
    const isTrusted = TRUSTED_ASSOCIATIONS.has(comment.author_association);
    if (!isAuthor && !isTrusted) {
      logger.info(`[issue #${issueNumber}] Ignoring /recheck from non-author user ${comment.user?.login}`);
      return { action: 'skipped', reason: 'unauthorized_recheck' };
    }
  }

  // Fetch freshest issue state so concurrent edits/labels are always reflected.
  const issue = await api.getIssue(issueNumber);
  if (issue.state !== 'open') {
    logger.info(`[issue #${issueNumber}] Issue is ${issue.state}. Skipping.`);
    return { action: 'skipped', reason: 'issue_not_open' };
  }

  const labelNames = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  if (!labelNames.includes(LABELS.FRIEND)) {
    logger.info(`[issue #${issueNumber}] Missing '${LABELS.FRIEND}' label. Skipping.`);
    return { action: 'skipped', reason: 'missing_friend_label' };
  }

  if (isRecheck && payload.comment?.id) {
    await api.createCommentReaction(payload.comment.id, 'eyes');
  }

  const branchName = `friend-link/issue-${issueNumber}`;
  const existingPrs = await api.listPulls({
    head: `${api.owner}:${branchName}`,
    state: 'all',
  });
  const mergedPr = existingPrs.find((p) => Boolean(p.merged_at));
  if (mergedPr) {
    logger.info(`[issue #${issueNumber}] Already merged via PR #${mergedPr.number}. Skipping.`);
    return { action: 'skipped', reason: 'already_merged', prNumber: mergedPr.number };
  }

  const lang = detectIssueLanguage(issue);
  const friendData = extractIssueFriendData(issue.body || '');

  // Deduplicate simultaneous `opened` + `labeled` triggers for identical issue body.
  // Explicit `/recheck` bypasses fingerprint dedup because external website/backlink may have changed.
  const fingerprint = computeFingerprint({ issueNumber, body: issue.body || '' });
  if (!isRecheck) {
    const comments = await api.listIssueComments(issueNumber);
    const lastFp = extractLastFingerprint(comments);
    if (lastFp === fingerprint) {
      logger.info(`[issue #${issueNumber}] Identical input already processed (fp=${fingerprint}). Skipping.`);
      return { action: 'skipped', reason: 'duplicate_fingerprint' };
    }
  }

  const repoInfo = await api.getRepo();
  const defaultBranch = repoInfo.default_branch || 'main';
  const { entries: existingEntries, fileNames: existingFileNames } = await loadExistingFriendsFromRepo(
    api,
    defaultBranch,
  );

  // Full validation (schema + uniqueness + reachability + reciprocal backlink) BEFORE creating branch/PR.
  const result = await validateFriendEntry(friendData, {
    siteBase,
    existingEntries,
    fetchImpl,
  });

  const labelPlan = computeValidationLabels([result]);
  await api.syncLabels(issueNumber, labelPlan);

  if (!result.passed) {
    const comment = renderIssueFailedComment({ result, lang, siteBase, runUrl, fingerprint });
    await api.createIssueComment(issueNumber, comment);
    logger.info(`[issue #${issueNumber}] Validation failed; posted checklist comment.`);
    return { action: 'validation_failed', result };
  }

  // Validation passed -> create/update branch, commit JSON, create/update PR for manual review & merge.
  const openPr = existingPrs.find((p) => p.state === 'open') || null;
  const canonicalJson = formatFriendJson(result.normalized);

  let filePath = resolveUniqueFriendFilePath(result.normalized.name, issueNumber, existingFileNames);
  if (openPr) {
    const openPrFiles = await api.listPullFiles(openPr.number);
    const existingFriendFile = openPrFiles
      .map((f) => decodeRepoPath(f.filename))
      .find((p) => p.startsWith(FRIENDS_DIR) && p.endsWith('.json'));
    if (existingFriendFile) filePath = existingFriendFile;
  }

  try {
    const baseRef = await api.getRef(`heads/${defaultBranch}`);
    const baseSha = baseRef.object.sha;

    try {
      await api.createRef(`refs/heads/${branchName}`, baseSha);
    } catch (err) {
      if (err?.status !== 422) throw err;
    }

    let existingFileSha;
    let shouldCommit = true;
    try {
      const current = await api.getTextFile(filePath, { ref: branchName });
      existingFileSha = current.sha;
      if (current.content === canonicalJson) {
        shouldCommit = false;
      }
    } catch (err) {
      if (err?.status !== 404) throw err;
    }

    if (shouldCommit) {
      await api.createOrUpdateFile({
        path: filePath,
        message: `feat(friends): add ${result.normalized.name} via #${issueNumber}`,
        content: canonicalJson,
        branch: branchName,
        sha: existingFileSha,
      });
    }

    const prTitle = `friend: ${result.normalized.name}`;
    const prBody = renderGeneratedPrBody({ issueNumber, filePath, result, lang, siteBase });

    let pr = openPr;
    if (!pr) {
      pr = await api.createPull({
        title: prTitle,
        head: branchName,
        base: defaultBranch,
        body: prBody,
      });
    } else {
      pr = await api.updatePull(pr.number, { title: prTitle, body: prBody });
    }

    // Apply full passing labels to the PR so the maintainer sees all checks passed at a glance.
    await api.syncLabels(pr.number, labelPlan);

    const comment = renderIssuePrReadyComment({
      pr,
      filePath,
      updatedExistingPr: Boolean(openPr),
      result,
      lang,
      siteBase,
      runUrl,
      fingerprint,
    });
    await api.createIssueComment(issueNumber, comment);

    logger.info(`[issue #${issueNumber}] ${openPr ? 'Updated' : 'Created'} PR #${pr.number} for manual merge.`);
    return {
      action: openPr ? 'pr_updated' : 'pr_created',
      prNumber: pr.number,
      filePath,
    };
  } catch (err) {
    logger.error(`[issue #${issueNumber}] Failed to create/update PR: ${err?.message || err}`);
    const fallbackComment = renderIssueFallbackComment({
      friendData: result.normalized,
      filePath,
      error: err?.message || String(err),
      lang,
      runUrl,
      fingerprint,
    });
    await api.createIssueComment(issueNumber, fallbackComment);
    return { action: 'pr_creation_failed', error: err?.message || String(err) };
  }
}
