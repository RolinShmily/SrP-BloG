import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FRIENDS_DIR, FRIENDS_DIR_NAME, readLocalSiteUrl } from './constants.mjs';
import { GitHubApi } from './github-api.mjs';
import { formatValidationChecklist } from './messages.mjs';
import { processFriendLinkIssue } from './process-issue.mjs';
import { processFriendLinkPr } from './process-pr.mjs';
import { parseJsonText, validateFriendEntry } from './validator.mjs';

function parseRepoSlug(slug) {
  const [owner, repo] = String(slug || '').split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY value: "${slug}" (expected "owner/repo")`);
  }
  return { owner, repo };
}

function readEventPayload() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    throw new Error('Missing GITHUB_EVENT_PATH environment variable.');
  }
  return JSON.parse(fs.readFileSync(eventPath, 'utf8'));
}

function buildRunUrl() {
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const repo = process.env.GITHUB_REPOSITORY || '';
  const runId = process.env.GITHUB_RUN_ID || '';
  return repo && runId ? `${server}/${repo}/actions/runs/${runId}` : '';
}

function loadLocalFriends(repoRoot = process.cwd()) {
  const dir = path.join(repoRoot, FRIENDS_DIR_NAME);
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.json'))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  const entries = [];
  for (const name of files) {
    const absPath = path.join(dir, name);
    try {
      const data = parseJsonText(fs.readFileSync(absPath, 'utf8'));
      entries.push({ path: `${FRIENDS_DIR}${name}`, data });
    } catch {
      // Skip malformed files when loading peers; target file parse errors are reported explicitly.
    }
  }
  return entries;
}

async function runLocalCheck(targetFiles) {
  const repoRoot = process.cwd();
  const siteBase = readLocalSiteUrl(repoRoot);
  const existingEntries = loadLocalFriends(repoRoot);

  const targets =
    targetFiles.length > 0
      ? targetFiles.map((f) => path.resolve(repoRoot, f))
      : existingEntries.map((e) => path.resolve(repoRoot, e.path));

  if (targets.length === 0) {
    console.log('No friend link JSON files found.');
    return 0;
  }

  let failures = 0;
  for (const absPath of targets) {
    const relPath = path.relative(repoRoot, absPath).replace(/\\/g, '/');
    let parsed;
    try {
      parsed = parseJsonText(fs.readFileSync(absPath, 'utf8'));
    } catch (err) {
      console.error(`❌ ${relPath}: Invalid JSON (${err?.message || err})`);
      failures += 1;
      continue;
    }

    const result = await validateFriendEntry(parsed, {
      siteBase,
      existingEntries,
      currentPath: relPath,
    });
    console.log(formatValidationChecklist(result, { lang: 'en', siteBase, filePath: relPath }));
    console.log('');
    if (!result.passed) failures += 1;
  }

  return failures === 0 ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0];

  if (command === 'check') {
    const exitCode = await runLocalCheck(argv.slice(1).filter((arg) => arg !== '--'));
    process.exitCode = exitCode;
    return;
  }

  if (command !== 'issue' && command !== 'pr') {
    console.error('Usage: node scripts/friend-link/cli.mjs <issue|pr|check [file...]>');
    process.exitCode = 1;
    return;
  }

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error('Missing GITHUB_TOKEN environment variable.');
  }
  const { owner, repo } = parseRepoSlug(process.env.GITHUB_REPOSITORY);
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const payload = readEventPayload();
  const siteBase = readLocalSiteUrl(process.cwd());
  const mergeToken = process.env.MERGE_TOKEN || '';
  const runUrl = buildRunUrl();

  const api = new GitHubApi({ token, owner, repo });

  if (command === 'issue') {
    const outcome = await processFriendLinkIssue({
      api,
      eventName,
      payload,
      siteBase,
      mergeToken,
      runUrl,
    });
    console.log('[friend-link:issue] outcome:', JSON.stringify({ action: outcome.action, reason: outcome.reason }));
  } else {
    const outcome = await processFriendLinkPr({
      api,
      eventName,
      payload,
      siteBase,
      mergeToken,
      runUrl,
    });
    console.log('[friend-link:pr] outcome:', JSON.stringify({ action: outcome.action, reason: outcome.reason }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[friend-link] Fatal error:', err);
    process.exit(1);
  });
}
