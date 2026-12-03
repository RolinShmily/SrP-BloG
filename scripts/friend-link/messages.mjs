import { FINGERPRINT_MARKER_PREFIX, LABELS, STATUS_LABELS } from './constants.mjs';

export function buildFingerprintMarker(fingerprint) {
  return `${FINGERPRINT_MARKER_PREFIX}${fingerprint} -->`;
}

export function extractLastFingerprint(comments) {
  if (!Array.isArray(comments)) return null;
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const body = comments[i]?.body || '';
    const idx = body.indexOf(FINGERPRINT_MARKER_PREFIX);
    if (idx >= 0) {
      const rest = body.slice(idx + FINGERPRINT_MARKER_PREFIX.length);
      const end = rest.indexOf('-->');
      if (end > 0) return rest.slice(0, end).trim();
    }
  }
  return null;
}

/**
 * Computes exact label additions & removals from one or more validation results.
 */
export function computeValidationLabels(results) {
  const list = Array.isArray(results) ? results : [results];
  const allSiteOk = list.length > 0 && list.every((r) => r.siteCheck?.ok);
  const allAvatarOk = list.length > 0 && list.every((r) => r.avatarCheck?.ok);
  const allBacklinkOk = list.length > 0 && list.every((r) => r.backlinkCheck?.ok);

  const add = [
    LABELS.FRIEND,
    allSiteOk ? LABELS.SITE_OK : LABELS.SITE_BAD,
    allAvatarOk ? LABELS.AVATAR_OK : LABELS.AVATAR_BAD,
    allBacklinkOk ? LABELS.BACKLINK_VERIFIED : LABELS.BACKLINK_PENDING,
  ];
  if (allSiteOk && allAvatarOk) {
    add.push(LABELS.ALL_OK);
  }

  const remove = STATUS_LABELS.filter((label) => !add.includes(label));
  return { add, remove };
}

function formatFooter({ lang = 'en', runUrl = '', fingerprint = '' } = {}) {
  const lines = ['', '', '---'];
  if (lang === 'zh') {
    lines.push('*此评论由 GitHub Actions 自动生成。*');
  } else {
    lines.push('*This comment was generated automatically by GitHub Actions.*');
  }
  if (runUrl) {
    lines.push(lang === 'zh' ? `🔗 [查看运行日志](${runUrl})` : `🔗 [View Action Run](${runUrl})`);
  }
  if (fingerprint) {
    lines.push(buildFingerprintMarker(fingerprint));
  }
  return lines.join('\n');
}

function formatBacklinkDebug(check, lang) {
  if (!check || check.skipped) return [];
  const lines = [];
  if (check.finalUrl || typeof check.status === 'number' || check.contentType || check.title) {
    lines.push(lang === 'zh' ? '  - 调试信息：' : '  - Debug Info:');
    if (check.finalUrl) lines.push(`    - Final URL: ${check.finalUrl}`);
    if (typeof check.status === 'number') lines.push(`    - Status: ${check.status}`);
    if (check.contentType) lines.push(`    - Content-Type: ${check.contentType}`);
    if (check.title) lines.push(`    - Page Title: ${check.title}`);
  }
  return lines;
}

function formatSchemaErrors(errors, lang) {
  return errors.map((e) => {
    if (lang !== 'zh') return `  - ${e.message}`;
    switch (e.code) {
      case 'missing_field':
        return `  - 缺少必填字段 \`${e.field}\``;
      case 'forbidden_field':
        return `  - 禁止包含 \`${e.field}\` 字段`;
      case 'invalid_name':
        return `  - \`name\` 不能包含换行符`;
      case 'name_too_long':
        return `  - \`name\` 长度超出限制（${e.message}）`;
      case 'description_too_long':
        return `  - \`description\` 长度超出限制（${e.message}）`;
      case 'invalid_url':
        return `  - \`url\` 不是有效的公网 http(s) 地址`;
      case 'invalid_avatar':
        return `  - \`avatar\` 不是有效的公网 http(s) 地址`;
      case 'missing_backlink':
        return `  - 缺少回链地址 \`backlink\`（贵站放置本站链接的页面 URL）`;
      case 'invalid_backlink':
        return `  - \`backlink\` 不是有效的公网 http(s) 地址`;
      case 'self_url':
        return `  - \`url\` 不能指向本站自身`;
      case 'self_backlink':
        return `  - \`backlink\` 不能指向本站自身`;
      case 'backlink_host_mismatch':
        return `  - 回链域名必须与站点主域名一致（允许 \`www.\` 差异）`;
      case 'duplicate_url':
        return `  - 站点链接与已有友链重复（\`${e.conflictPath}\`）`;
      case 'duplicate_name':
        return `  - 站点名称与已有友链重复（\`${e.conflictPath}\`）`;
      default:
        return `  - ${e.message}`;
    }
  });
}

/**
 * Formats the checklist section for a single validated friend entry.
 */
export function formatValidationChecklist(result, { lang = 'en', siteBase, filePath } = {}) {
  const isZh = lang === 'zh';
  const lines = [];
  if (filePath) {
    lines.push(`#### \`${filePath}\``);
  }

  // 1. Format & uniqueness
  if (result.schema.ok) {
    lines.push(isZh ? '- ✅ **格式与唯一性校验**：通过' : '- ✅ **Format & Uniqueness**: Passed');
  } else {
    lines.push(isZh ? '- ❌ **格式与唯一性校验**：未通过' : '- ❌ **Format & Uniqueness**: Failed');
    lines.push(...formatSchemaErrors(result.schema.errors, lang));
  }

  // 2. Site URL reachability
  if (result.siteCheck.ok) {
    lines.push(
      isZh
        ? `- ✅ **站点可达性**：可访问（HTTP ${result.siteCheck.status}）`
        : `- ✅ **Site URL Reachability**: Reachable (HTTP ${result.siteCheck.status})`,
    );
  } else {
    lines.push(
      isZh
        ? `- ❌ **站点可达性**：${result.siteCheck.error}`
        : `- ❌ **Site URL Reachability**: ${result.siteCheck.error}`,
    );
  }

  // 3. Avatar URL reachability
  if (result.avatarCheck.ok) {
    lines.push(
      isZh
        ? `- ✅ **头像可达性**：可访问（HTTP ${result.avatarCheck.status}）`
        : `- ✅ **Avatar URL Reachability**: Reachable (HTTP ${result.avatarCheck.status})`,
    );
  } else {
    lines.push(
      isZh
        ? `- ❌ **头像可达性**：${result.avatarCheck.error}`
        : `- ❌ **Avatar URL Reachability**: ${result.avatarCheck.error}`,
    );
  }

  // 4. Reciprocal backlink
  if (result.backlinkCheck.ok) {
    lines.push(
      isZh
        ? `- ✅ **双向回链校验**：已在回链页检测到本站链接（\`${result.backlinkCheck.matchedUrl}\`）`
        : `- ✅ **Reciprocal Backlink**: Verified (\`${result.backlinkCheck.matchedUrl}\`)`,
    );
  } else {
    let errText = result.backlinkCheck.error;
    if (isZh && result.backlinkCheck.reason === 'link_not_found') {
      errText = `未在页面 HTML 的 \`<a href>\` 中找到指向 \`${siteBase}\` 的链接（若贵站为纯客户端渲染 SPA，静态校验无法执行 JS，请等待站长人工审核）`;
    } else if (isZh && result.backlinkCheck.reason === 'redirect_host_mismatch') {
      errText = `回链页面发生了跨域名重定向（${result.backlinkCheck.error}），请提供实际承载友链的同域名页面地址`;
    }
    lines.push(isZh ? `- ❌ **双向回链校验**：${errText}` : `- ❌ **Reciprocal Backlink**: ${errText}`);
    lines.push(...formatBacklinkDebug(result.backlinkCheck, lang));
  }

  return lines.join('\n');
}

export function renderIssueFailedComment({ result, lang, siteBase, runUrl, fingerprint }) {
  const isZh = lang === 'zh';
  const header = isZh
    ? '⚠️ **友链自动校验未通过**\n\n请根据以下检查结果修正后重新校验：'
    : '⚠️ **Friend link automated validation failed**\n\nPlease fix the issue(s) below:';

  const checklist = formatValidationChecklist(result, { lang, siteBase });

  const guide = isZh
    ? [
        '',
        '### 如何重新校验',
        '- 如需修改站点信息，请直接**编辑本 Issue**，机器人将自动重新校验。',
        '- 如仅在贵站补加了回链或修复了站点可访问性，请直接在本 Issue 下回复 `/recheck`。',
        `- 请确保贵站回链页面包含指向 \`${siteBase}\` 的可点击 \`<a>\` 链接。`,
      ].join('\n')
    : [
        '',
        '### How to re-run checks',
        '- To update your site info, simply **edit this issue** and the bot will re-validate automatically.',
        '- If you only updated your site or added our backlink, reply with `/recheck` in a new comment.',
        `- Make sure your backlink page includes a clickable \`<a>\` link pointing to \`${siteBase}\`.`,
      ].join('\n');

  return `${header}\n\n${checklist}\n${guide}${formatFooter({ lang, runUrl, fingerprint })}`;
}

export function renderIssueMergedComment({ pr, filePath, result, mergeResult, lang, siteBase, runUrl, fingerprint }) {
  const isZh = lang === 'zh';
  const checklist = formatValidationChecklist(result, { lang, siteBase });
  const deployNote = mergeResult.mergedBy === 'pat' || mergeResult.deployDispatched
    ? isZh
      ? '站点构建与部署已自动触发，稍后即可在友链页查看。'
      : 'Site build and deployment have been triggered automatically; your link will appear shortly.'
    : isZh
      ? '已合并到主分支，将在下次站点部署时上线。'
      : 'Merged into the main branch; it will go live on the next site deployment.';

  const body = isZh
    ? [
        '🎉 **友链校验全部通过，已自动合并上线！**',
        '',
        checklist,
        '',
        `- 生成文件：\`${filePath}\``,
        `- 关联 PR：#${pr.number}（[查看 PR](${pr.html_url})）`,
        `- ${deployNote}`,
      ].join('\n')
    : [
        '🎉 **All friend link checks passed — automatically merged!**',
        '',
        checklist,
        '',
        `- File created: \`${filePath}\``,
        `- Pull Request: #${pr.number} ([View PR](${pr.html_url}))`,
        `- ${deployNote}`,
      ].join('\n');

  return `${body}${formatFooter({ lang, runUrl, fingerprint })}`;
}

export function renderIssuePendingManualMergeComment({
  pr,
  filePath,
  result,
  mergeResult,
  lang,
  siteBase,
  runUrl,
  fingerprint,
}) {
  const isZh = lang === 'zh';
  const checklist = formatValidationChecklist(result, { lang, siteBase });

  const body = isZh
    ? [
        '✅ **友链校验全部通过，PR 已自动创建，等待站长人工合并**',
        '',
        checklist,
        '',
        `- 生成文件：\`${filePath}\``,
        `- 关联 PR：#${pr.number}（[查看 PR](${pr.html_url})）`,
        `- 自动合并未完成原因：\`${mergeResult.error}\``,
        '',
        '> 站长可在上述 PR 页面确认并一键合并（如需自动合并生效，请检查仓库 Actions 权限或 PAT 配置）。',
      ].join('\n')
    : [
        '✅ **All friend link checks passed — PR created, awaiting manual merge**',
        '',
        checklist,
        '',
        `- File created: \`${filePath}\``,
        `- Pull Request: #${pr.number} ([View PR](${pr.html_url}))`,
        `- Auto-merge could not complete: \`${mergeResult.error}\``,
        '',
        '> The site owner can review and merge the PR manually.',
      ].join('\n');

  return `${body}${formatFooter({ lang, runUrl, fingerprint })}`;
}

export function renderIssueFallbackComment({ friendData, filePath, error, lang, runUrl, fingerprint }) {
  const isZh = lang === 'zh';
  const jsonBlock = JSON.stringify(friendData, null, 2);
  const body = isZh
    ? [
        '⚠️ **友链校验已通过，但自动创建 PR 时遇到异常**',
        '',
        `错误信息：\`${error}\``,
        '',
        `已为您生成对应配置，站长可直接放入 \`${filePath}\`：`,
        '',
        '```json',
        jsonBlock,
        '```',
      ].join('\n')
    : [
        '⚠️ **Validation passed, but automatic PR creation encountered an error**',
        '',
        `Error: \`${error}\``,
        '',
        `Here is the generated configuration for \`${filePath}\`:`,
        '',
        '```json',
        jsonBlock,
        '```',
      ].join('\n');

  return `${body}${formatFooter({ lang, runUrl, fingerprint })}`;
}

export function renderPrValidationComment({
  entries,
  allPassed,
  autoMergeGate,
  mergeResult,
  siteBase,
  runUrl,
  fingerprint,
}) {
  const sections = entries.map(({ path, result }) =>
    formatValidationChecklist(result, { lang: 'en', siteBase, filePath: entries.length > 1 ? path : undefined }),
  );

  let headline;
  let extra = [];

  if (!allPassed) {
    headline = '⚠️ **Friend link automated validation failed**';
    extra = [
      '',
      'Please update your JSON file and push to this branch, or reply with `/recheck` after fixing your site/backlink.',
    ];
  } else if (mergeResult?.merged) {
    headline = '🎉 **All friend link checks passed — automatically merged!**';
    const deployNote =
      mergeResult.mergedBy === 'pat' || mergeResult.deployDispatched
        ? 'Site build and deployment have been triggered automatically.'
        : 'Merged into the main branch; it will go live on the next site deployment.';
    extra = ['', deployNote];
  } else if (autoMergeGate.allowed && mergeResult && !mergeResult.merged) {
    headline = '✅ **All friend link checks passed — awaiting manual merge**';
    extra = [
      '',
      `Auto-merge could not complete: \`${mergeResult.error}\``,
      '',
      '> If the error is `Resource not accessible by integration`, configure repository Actions permissions or an optional `PAT` secret, or merge this PR manually.',
    ];
  } else {
    headline = '✅ **All friend link checks passed — awaiting manual merge**';
    extra = [
      '',
      `Auto-merge skipped: ${autoMergeGate.reason}`,
    ];
  }

  const extraBlock = extra.length > 0 ? `\n${extra.join('\n')}` : '';
  return `${headline}\n\n${sections.join('\n\n')}${extraBlock}${formatFooter({
    lang: 'en',
    runUrl,
    fingerprint,
  })}`;
}

export function renderPrBlockedComment({ title, details, runUrl, fingerprint }) {
  const body = [`⛔ **${title}**`, '', ...details].join('\n');
  return `${body}${formatFooter({ lang: 'en', runUrl, fingerprint })}`;
}
