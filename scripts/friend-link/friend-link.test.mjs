import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  DEPLOY_WORKFLOW_FILE,
  LABELS,
  extractSiteUrlFromSource,
  readLocalSiteUrl,
} from './constants.mjs';
import { GitHubApi, GitHubApiError } from './github-api.mjs';
import { mergeValidatedPullRequest } from './merge.mjs';
import { computeValidationLabels, extractLastFingerprint } from './messages.mjs';
import { processFriendLinkIssue, resolveUniqueFriendFilePath } from './process-issue.mjs';
import { evaluateAutoMergeGate, processFriendLinkPr } from './process-pr.mjs';
import {
  checkReciprocalBacklink,
  checkUrlReachability,
  detectIssueLanguage,
  extractIssueFriendData,
  findBacklinkInHtml,
  isDirectFriendJsonPath,
  isSameSiteHost,
  parseJsonText,
  sanitizeFileStem,
  unwrapMarkdownUrl,
  validateFriendSchema,
} from './validator.mjs';

const SITE_BASE = 'https://blog.srprolin.com';

function createMockFetch(routes) {
  return async (url) => {
    const href = String(url);
    const handler = routes[href];
    if (!handler) {
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    if (typeof handler === 'function') return handler(href);
    const { status = 200, body = '', headers = {}, finalUrl } = handler;
    const res = new Response(body, { status, headers });
    if (finalUrl) {
      Object.defineProperty(res, 'url', { value: finalUrl });
    }
    return res;
  };
}

/**
 * In-memory mock implementing the GitHubApi interface for end-to-end Issue/PR workflow tests.
 */
function createMockGitHubApi({
  owner = 'RolinShmily',
  repo = 'SrP-BloG',
  defaultBranch = 'main',
  filesByRef = {},
  issues = {},
  pulls = {},
  pullFiles = {},
  comments = {},
  mergeBehavior = null,
} = {}) {
  const state = {
    owner,
    repo,
    defaultBranch,
    filesByRef: structuredClone(filesByRef),
    refs: { [`heads/${defaultBranch}`]: 'base-sha-000' },
    issues: structuredClone(issues),
    pulls: structuredClone(pulls),
    pullFiles: structuredClone(pullFiles),
    comments: structuredClone(comments),
    reactions: [],
    createdPulls: [],
    mergedPulls: [],
    deletedRefs: [],
    dispatchedWorkflows: [],
    updatedPulls: [],
    nextPrNumber: 100,
    mergeBehavior,
  };

  function makeApi(tokenLabel = 'github_token') {
    const api = {
      owner: state.owner,
      repo: state.repo,
      tokenLabel,
      state,
      withToken(token) {
        return makeApi(token);
      },
      async getRepo() {
        return { default_branch: state.defaultBranch };
      },
      async getRef(ref) {
        const sha = state.refs[ref];
        if (!sha) throw new GitHubApiError('Not Found', { status: 404 });
        return { object: { sha } };
      },
      async createRef(ref, sha) {
        const shortRef = ref.replace(/^refs\//, '');
        if (state.refs[shortRef]) throw new GitHubApiError('Reference already exists', { status: 422 });
        state.refs[shortRef] = sha;
        state.filesByRef[shortRef.replace(/^heads\//, '')] = structuredClone(
          state.filesByRef[state.defaultBranch] || {},
        );
        return { ref, object: { sha } };
      },
      async deleteRef(ref) {
        state.deletedRefs.push(ref);
        delete state.refs[ref];
        return true;
      },
      async getContent(dirPath, { ref = state.defaultBranch } = {}) {
        const bucket = state.filesByRef[ref] || {};
        const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
        const items = Object.keys(bucket)
          .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
          .map((p) => ({ type: 'file', path: p, name: p.slice(prefix.length) }));
        return items;
      },
      async getTextFile(filePath, { ref = state.defaultBranch } = {}) {
        const bucket = state.filesByRef[ref] || {};
        if (!(filePath in bucket)) {
          throw new GitHubApiError(`Not Found: ${filePath}@${ref}`, { status: 404 });
        }
        return { sha: `sha-${filePath}`, content: bucket[filePath] };
      },
      async createOrUpdateFile({ path: filePath, content, branch }) {
        if (!state.filesByRef[branch]) state.filesByRef[branch] = {};
        state.filesByRef[branch][filePath] = content;
        const newSha = `commit-${branch}-${Object.keys(state.filesByRef[branch]).length}`;
        state.refs[`heads/${branch}`] = newSha;
        return { commit: { sha: newSha } };
      },
      async getIssue(num) {
        const issue = state.issues[num];
        if (!issue) throw new GitHubApiError('Not Found', { status: 404 });
        return structuredClone(issue);
      },
      async listIssueComments(num) {
        return structuredClone(state.comments[num] || []);
      },
      async createIssueComment(num, body) {
        if (!state.comments[num]) state.comments[num] = [];
        const comment = { id: state.comments[num].length + 1, body };
        state.comments[num].push(comment);
        return comment;
      },
      async createCommentReaction(commentId, content) {
        state.reactions.push({ commentId, content });
        return { commentId, content };
      },
      async syncLabels(num, { add = [], remove = [] } = {}) {
        const target = state.issues[num] || state.pulls[num];
        if (!target) return { added: [], removed: [] };
        const addSet = new Set(add);
        const removeSet = new Set(remove);
        for (const l of addSet) removeSet.delete(l);

        const current = new Set((target.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
        const removed = [];
        for (const l of removeSet) {
          if (current.delete(l)) removed.push(l);
        }
        const added = [];
        for (const l of addSet) {
          if (!current.has(l)) {
            current.add(l);
            added.push(l);
          }
        }
        target.labels = [...current].map((name) => ({ name }));
        return { added, removed };
      },
      async getPull(num) {
        const pr = state.pulls[num];
        if (!pr) throw new GitHubApiError('Not Found', { status: 404 });
        return structuredClone(pr);
      },
      async listPulls({ head, state: prState = 'all' } = {}) {
        return Object.values(state.pulls)
          .filter((p) => {
            if (prState !== 'all' && p.state !== prState) return false;
            if (head) {
              const prHead = `${p.head.repo?.owner?.login || state.owner}:${p.head.ref}`;
              return prHead === head;
            }
            return true;
          })
          .map((p) => structuredClone(p));
      },
      async listPullFiles(num) {
        return structuredClone(state.pullFiles[num] || []);
      },
      async createPull({ title, head, base, body }) {
        const num = state.nextPrNumber++;
        const pr = {
          number: num,
          state: 'open',
          draft: false,
          title,
          body,
          html_url: `https://github.com/${state.owner}/${state.repo}/pull/${num}`,
          head: { ref: head, sha: state.refs[`heads/${head}`] || 'head-sha-1', repo: { owner: { login: state.owner }, name: state.repo } },
          base: { ref: base, sha: state.refs[`heads/${base}`] || 'base-sha-000' },
          labels: [],
          merged_at: null,
        };
        state.pulls[num] = pr;
        state.issues[num] = pr;
        state.createdPulls.push(pr);
        return structuredClone(pr);
      },
      async updatePull(num, patch) {
        Object.assign(state.pulls[num], patch);
        state.updatedPulls.push({ num, patch });
        return structuredClone(state.pulls[num]);
      },
      async mergePull(num, opts) {
        if (state.mergeBehavior) {
          const outcome = await state.mergeBehavior({ tokenLabel, num, opts });
          if (outcome instanceof Error) throw outcome;
        }
        state.mergedPulls.push({ tokenLabel, num, opts });
        if (state.pulls[num]) {
          state.pulls[num].state = 'closed';
          state.pulls[num].merged_at = '2026-12-03T17:00:00Z';
        }
        return { merged: true, sha: `merge-sha-${num}` };
      },
      async dispatchWorkflow(workflowFile, ref) {
        state.dispatchedWorkflows.push({ tokenLabel, workflowFile, ref });
        return {};
      },
    };
    return api;
  }

  return makeApi('github_token');
}

describe('constants & path utilities', () => {
  test('reads canonical site URL from real src/config/site.ts', () => {
    assert.equal(readLocalSiteUrl(), 'https://blog.srprolin.com');
    assert.equal(
      extractSiteUrlFromSource('export const siteConfig = {\n  url: "https://example.org/",\n};\n'),
      'https://example.org',
    );
  });

  test('isDirectFriendJsonPath rejects subdirectories, traversal, and non-json files', () => {
    assert.equal(isDirectFriendJsonPath('content/friends/Alice.json'), true);
    assert.equal(isDirectFriendJsonPath('content/friends/%E9%9B%A8%E6%9C%88.json'), true);
    assert.equal(isDirectFriendJsonPath('content/friends/sub/Alice.json'), false);
    assert.equal(isDirectFriendJsonPath('content/friends/../evil.json'), false);
    assert.equal(isDirectFriendJsonPath('content/friends/readme.md'), false);
    assert.equal(isDirectFriendJsonPath('content/friends/.json'), false);
    assert.equal(isDirectFriendJsonPath('src/config/site.ts'), false);
  });

  test('resolveUniqueFriendFilePath avoids silently overwriting colliding filenames', () => {
    const existing = new Set(['雨月空间.json', 'my_blog.json']);
    assert.equal(resolveUniqueFriendFilePath('New Blog', 42, existing), 'content/friends/New_Blog.json');
    assert.equal(resolveUniqueFriendFilePath('雨月空间', 42, existing), 'content/friends/雨月空间-42.json');
    assert.equal(sanitizeFileStem('../a/b:c', 'fallback'), 'a_b_c');
    assert.equal(sanitizeFileStem('///...', 'fallback'), 'fallback');
  });
});

describe('issue parsing & language detection', () => {
  test('parses Chinese & English forms without truncating `#` inside values', () => {
    const zhBody = [
      '### 站点名称',
      '',
      'C# 技术博客',
      '',
      '### 站点链接',
      '',
      'https://csharp.example.com/',
      '',
      '### 站点描述',
      '',
      '分享 C# / .NET 与 #后端开发 笔记',
      '',
      '### 站点头像',
      '',
      'https://csharp.example.com/avatar.png',
      '',
      '### 回链地址',
      '',
      'https://csharp.example.com/friends#links',
    ].join('\n');

    const parsed = extractIssueFriendData(zhBody);
    assert.deepEqual(parsed, {
      name: 'C# 技术博客',
      url: 'https://csharp.example.com/',
      description: '分享 C# / .NET 与 #后端开发 笔记',
      avatar: 'https://csharp.example.com/avatar.png',
      backlink: 'https://csharp.example.com/friends#links',
    });

    assert.equal(detectIssueLanguage({ title: '[友链申请] C#', body: zhBody, labels: ['friend-link'] }), 'zh');
    assert.equal(detectIssueLanguage({ title: '[Friend Link] Test', body: '### Site Name\nTest', labels: [] }), 'en');
  });

  test('treats GitHub `_No response_` placeholder as empty', () => {
    const body = '### Site Name\n\n_No response_\n\n### Site URL\n\nhttps://example.com';
    const parsed = extractIssueFriendData(body);
    assert.equal(parsed.name, '');
    assert.equal(parsed.url, 'https://example.com');
  });

  test('unwraps Markdown link syntax and strips invisible zero-width/BOM characters', () => {
    assert.equal(unwrapMarkdownUrl('`https://example.com/`'), 'https://example.com/');
    assert.equal(unwrapMarkdownUrl('<https://example.com/friends>'), 'https://example.com/friends');
    assert.equal(unwrapMarkdownUrl('[My Blog](https://example.com/)'), 'https://example.com/');
    assert.equal(unwrapMarkdownUrl('\uFEFF\u200Bhttps://example.com/\u200B'), 'https://example.com/');
    assert.deepEqual(parseJsonText('\uFEFF{"name":"BOM"}'), { name: 'BOM' });
  });
});

describe('schema, uniqueness & host validation', () => {
  const existing = [
    { path: 'content/friends/Existing.json', data: { name: 'Existing Blog', url: 'https://existing.example.com/' } },
  ];

  test('passes valid friend entry and allows www./apex host pair', () => {
    assert.equal(isSameSiteHost('example.com', 'www.example.com'), true);
    assert.equal(isSameSiteHost('www.example.com', 'example.com'), true);
    assert.equal(isSameSiteHost('alice.github.io', 'bob.github.io'), false);

    const res = validateFriendSchema(
      {
        name: 'Alice Blog',
        url: 'https://alice.example.com',
        description: 'Notes on systems.',
        avatar: 'https://cdn.example.com/avatar.png',
        backlink: 'https://www.alice.example.com/friends',
      },
      { siteBase: SITE_BASE, existingEntries: existing },
    );
    assert.equal(res.ok, true);
  });

  test('rejects vip, private hosts, self-links, duplicates, and mismatched backlink host', () => {
    const res = validateFriendSchema(
      {
        name: 'existing blog',
        url: 'https://existing.example.com',
        description: 'test',
        avatar: 'http://127.0.0.1/a.png',
        backlink: 'https://other.example.org/friends',
        vip: true,
      },
      { siteBase: SITE_BASE, existingEntries: existing },
    );
    assert.equal(res.ok, false);
    const codes = new Set(res.errors.map((e) => e.code));
    assert.ok(codes.has('forbidden_field'));
    assert.ok(codes.has('invalid_avatar'));
    assert.ok(codes.has('backlink_host_mismatch'));
    assert.ok(codes.has('duplicate_url'));
    assert.ok(codes.has('duplicate_name'));
  });

  test('rejects pointing url or backlink to own blog', () => {
    const res = validateFriendSchema(
      {
        name: 'Self',
        url: 'https://blog.srprolin.com/',
        description: 'Self',
        avatar: 'https://example.com/a.png',
        backlink: 'https://blog.srprolin.com/friends/',
      },
      { siteBase: SITE_BASE },
    );
    const codes = new Set(res.errors.map((e) => e.code));
    assert.ok(codes.has('self_url'));
    assert.ok(codes.has('self_backlink'));
  });
});

describe('HTML backlink detection & URL reachability', () => {
  test('findBacklinkInHtml matches real <a> links and ignores comments & spoofed domains', () => {
    assert.equal(
      findBacklinkInHtml('<a class="card" href="https://blog.srprolin.com/">SrP</a>', SITE_BASE).found,
      true,
    );
    assert.equal(
      findBacklinkInHtml("<a href='https://blog.srprolin.com'>SrP</a>", SITE_BASE).found,
      true,
    );
    assert.equal(
      findBacklinkInHtml('<!-- <a href="https://blog.srprolin.com/">commented out</a> -->', SITE_BASE).found,
      false,
    );
    assert.equal(
      findBacklinkInHtml('<a href="https://evil-blog.srprolin.com/">Spoof</a>', SITE_BASE).found,
      false,
    );
    assert.equal(
      findBacklinkInHtml('<a href="https://evil.com/?ref=https://blog.srprolin.com">Query</a>', SITE_BASE).found,
      false,
    );
  });

  test('checkUrlReachability rejects text/html when checking avatar URLs', async () => {
    const mockFetch = createMockFetch({
      'https://alice.example.com/avatar.png': { status: 200, headers: { 'content-type': 'image/png' } },
      'https://alice.example.com/soft404.png': { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    });

    const okRes = await checkUrlReachability('https://alice.example.com/avatar.png', {
      rejectHtml: true,
      fetchImpl: mockFetch,
    });
    assert.equal(okRes.ok, true);

    const htmlRes = await checkUrlReachability('https://alice.example.com/soft404.png', {
      rejectHtml: true,
      fetchImpl: mockFetch,
    });
    assert.equal(htmlRes.ok, false);
  });

  test('checkReciprocalBacklink returns matched URL and debug metadata', async () => {
    const mockFetch = createMockFetch({
      'https://alice.example.com/friends/': {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><title>Friends</title></head><body><a href="https://blog.srprolin.com/">SrP</a></body></html>',
      },
    });
    const res = await checkReciprocalBacklink('https://alice.example.com/friends/', {
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.matchedUrl, 'https://blog.srprolin.com/');
    assert.equal(res.title, 'Friends');
  });

  test('blocks cross-domain redirect hijack on backlink & private-host redirect SSRF, and retries transient 502', async () => {
    let transientCalls = 0;
    const mockFetch = createMockFetch({
      'https://evil.example.com/friends': {
        status: 200,
        finalUrl: 'https://nitrene.fun/friends/',
        headers: { 'content-type': 'text/html' },
        body: '<a href="https://blog.srprolin.com/">SrP</a>',
      },
      'https://alice.example.com/friends': {
        status: 200,
        finalUrl: 'https://www.alice.example.com/friends/',
        headers: { 'content-type': 'text/html' },
        body: '<a href="https://blog.srprolin.com/">SrP</a>',
      },
      'https://ssrf.example.com/': {
        status: 200,
        finalUrl: 'http://127.0.0.1:8080/admin',
        headers: { 'content-type': 'text/html' },
      },
      'https://flaky.example.com/': () => {
        transientCalls += 1;
        return new Response('ok', {
          status: transientCalls === 1 ? 502 : 200,
          headers: { 'content-type': 'text/html' },
        });
      },
    });

    const hijacked = await checkReciprocalBacklink('https://evil.example.com/friends', {
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      delayFn: async () => {},
    });
    assert.equal(hijacked.ok, false);
    assert.equal(hijacked.reason, 'redirect_host_mismatch');

    const sameSiteRedirect = await checkReciprocalBacklink('https://alice.example.com/friends', {
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      delayFn: async () => {},
    });
    assert.equal(sameSiteRedirect.ok, true);

    const ssrf = await checkUrlReachability('https://ssrf.example.com/', {
      fetchImpl: mockFetch,
      delayFn: async () => {},
    });
    assert.equal(ssrf.ok, false);
    assert.match(ssrf.error, /Redirect target/i);

    const flaky = await checkUrlReachability('https://flaky.example.com/', {
      fetchImpl: mockFetch,
      delayFn: async () => {},
    });
    assert.equal(flaky.ok, true);
    assert.equal(transientCalls, 2);
  });
});

describe('labels & merge token fallback', () => {
  test('computeValidationLabels accurately removes stale unreachable labels on retry', () => {
    const failPlan = computeValidationLabels([
      { siteCheck: { ok: true }, avatarCheck: { ok: false }, backlinkCheck: { ok: false } },
    ]);
    assert.ok(failPlan.add.includes(LABELS.SITE_OK));
    assert.ok(failPlan.add.includes(LABELS.AVATAR_BAD));
    assert.ok(failPlan.remove.includes(LABELS.ALL_OK));

    const passPlan = computeValidationLabels([
      { siteCheck: { ok: true }, avatarCheck: { ok: true }, backlinkCheck: { ok: true } },
    ]);
    assert.ok(passPlan.add.includes(LABELS.AVATAR_OK));
    assert.ok(passPlan.add.includes(LABELS.ALL_OK));
    assert.ok(passPlan.remove.includes(LABELS.AVATAR_BAD));
    assert.ok(passPlan.remove.includes(LABELS.BACKLINK_PENDING));
  });

  test('GitHubApi.syncLabels removes stale unreachable label even when site:reachable is already present', async () => {
    const requests = [];
    const mockFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = new URL(url);
      requests.push({ method, path: u.pathname, body: init.body ? JSON.parse(init.body) : null });

      if (method === 'GET' && u.pathname.includes('/labels/')) {
        return new Response(JSON.stringify({ name: 'ok' }), { status: 200 });
      }
      if (method === 'GET' && u.pathname.endsWith('/issues/55')) {
        return new Response(
          JSON.stringify({
            number: 55,
            labels: [{ name: LABELS.FRIEND }, { name: LABELS.SITE_OK }, { name: LABELS.AVATAR_BAD }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const api = new GitHubApi({ token: 'tok', owner: 'o', repo: 'r', fetchImpl: mockFetch });
    const diff = await api.syncLabels(55, {
      add: [LABELS.FRIEND, LABELS.SITE_OK, LABELS.AVATAR_OK, LABELS.ALL_OK],
      remove: [LABELS.AVATAR_BAD, LABELS.SITE_BAD],
    });

    assert.deepEqual(diff.removed, [LABELS.AVATAR_BAD]);
    assert.deepEqual(diff.added.sort(), [LABELS.ALL_OK, LABELS.AVATAR_OK].sort());
    assert.ok(
      requests.some((r) => r.method === 'DELETE' && r.path.endsWith(encodeURIComponent(LABELS.AVATAR_BAD))),
    );
  });

  test('mergeValidatedPullRequest falls back from expired PAT to GITHUB_TOKEN and dispatches deploy.yml', async () => {
    let attempts = 0;
    const api = createMockGitHubApi({
      mergeBehavior({ tokenLabel }) {
        attempts += 1;
        if (tokenLabel === 'expired-pat') {
          return new GitHubApiError('Bad credentials', { status: 401 });
        }
        return null;
      },
    });

    const result = await mergeValidatedPullRequest({
      api,
      mergeToken: 'expired-pat',
      pullNumber: 7,
      headSha: 'abc123',
      defaultBranch: 'main',
      commitTitle: 'feat(friends): add Test (#7)',
      deleteBranchRef: 'friend-link/issue-7',
      delayFn: async () => {},
      logger: { info() {}, warn() {}, error() {} },
    });

    assert.equal(attempts, 2);
    assert.equal(result.merged, true);
    assert.equal(result.mergedBy, 'github_token');
    assert.equal(result.deployDispatched, true);
    assert.deepEqual(api.state.deletedRefs, ['heads/friend-link/issue-7']);
    assert.equal(api.state.dispatchedWorkflows[0].workflowFile, DEPLOY_WORKFLOW_FILE);
    assert.equal(api.state.mergedPulls[0].opts.sha, 'abc123');
  });

  test('mergeValidatedPullRequest retries transient 405 not-mergeable right after PR creation', async () => {
    let tries = 0;
    const api = createMockGitHubApi({
      mergeBehavior() {
        tries += 1;
        if (tries === 1) {
          return new GitHubApiError('Pull Request is not mergeable', { status: 405 });
        }
        return null;
      },
    });

    const result = await mergeValidatedPullRequest({
      api,
      pullNumber: 8,
      headSha: 'sha-8',
      defaultBranch: 'main',
      delayFn: async () => {},
      logger: { info() {}, warn() {}, error() {} },
    });

    assert.equal(tries, 2);
    assert.equal(result.merged, true);
  });
});

describe('end-to-end Issue workflow (processFriendLinkIssue)', () => {
  const validBody = [
    '### 站点名称',
    'Alice Blog',
    '### 站点链接',
    'https://alice.example.com/',
    '### 站点描述',
    'A personal blog about Linux & Rust.',
    '### 站点头像',
    'https://alice.example.com/avatar.png',
    '### 回链地址',
    'https://alice.example.com/friends/',
  ].join('\n');

  test('fails validation on Issue without creating branch or PR, then succeeds on /recheck', async () => {
    let hasBacklink = false;
    const mockFetch = createMockFetch({
      'https://alice.example.com/': { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
      'https://alice.example.com/avatar.png': { status: 200, headers: { 'content-type': 'image/png' }, body: 'img' },
      'https://alice.example.com/friends/': () =>
        new Response(
          hasBacklink
            ? '<html><body><a href="https://blog.srprolin.com/">SrP-BloG</a></body></html>'
            : '<html><body>No links yet</body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        ),
    });

    const api = createMockGitHubApi({
      filesByRef: {
        main: {
          'content/friends/Alice_Blog.json': JSON.stringify({
            name: 'Old Name Same Filename',
            url: 'https://old.example.org/',
            description: 'Existing entry',
            avatar: 'https://old.example.org/a.png',
          }),
        },
      },
      issues: {
        12: {
          number: 12,
          state: 'open',
          title: '[友链申请] Alice Blog',
          body: validBody,
          user: { id: 99, login: 'alice' },
          labels: [{ name: LABELS.FRIEND }],
        },
      },
    });

    const silent = { info() {}, warn() {}, error() {} };

    // 1. Initial opened event -> fails backlink check, creates NO PR
    const first = await processFriendLinkIssue({
      api,
      eventName: 'issues',
      payload: { issue: api.state.issues[12] },
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      logger: silent,
    });
    assert.equal(first.action, 'validation_failed');
    assert.equal(api.state.createdPulls.length, 0);
    assert.equal(api.state.comments[12].length, 1);
    assert.ok(extractLastFingerprint(api.state.comments[12]));

    // 2. Duplicate labeled trigger with identical body -> skipped by fingerprint dedup
    const dup = await processFriendLinkIssue({
      api,
      eventName: 'issues',
      payload: { issue: api.state.issues[12] },
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      logger: silent,
    });
    assert.equal(dup.action, 'skipped');
    assert.equal(dup.reason, 'duplicate_fingerprint');

    // 3. Stranger comments `/recheck` -> ignored
    const stranger = await processFriendLinkIssue({
      api,
      eventName: 'issue_comment',
      payload: {
        issue: api.state.issues[12],
        comment: { id: 500, body: '/recheck', user: { id: 777, login: 'stranger', type: 'User' }, author_association: 'NONE' },
      },
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      logger: silent,
    });
    assert.equal(stranger.action, 'skipped');
    assert.equal(stranger.reason, 'unauthorized_recheck');

    // 4. Author adds backlink on their site and replies `/recheck` -> passes, avoids filename collision, creates PR & auto-merges!
    hasBacklink = true;
    const recheck = await processFriendLinkIssue({
      api,
      eventName: 'issue_comment',
      payload: {
        issue: api.state.issues[12],
        comment: { id: 501, body: '/recheck', user: { id: 99, login: 'alice', type: 'User' }, author_association: 'NONE' },
      },
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      logger: silent,
    });
    assert.equal(recheck.action, 'merged');
    // Must not overwrite existing Alice_Blog.json
    assert.equal(recheck.filePath, 'content/friends/Alice_Blog-12.json');
    assert.equal(api.state.createdPulls.length, 1);
    assert.equal(api.state.mergedPulls.length, 1);
    assert.equal(api.state.dispatchedWorkflows.length, 1);
    assert.equal(api.state.reactions.length, 1);
    assert.ok(api.state.comments[12][1].body.includes('#100'));
    assert.ok(!api.state.comments[12][1].body.includes('遇到异常'));
  });
});

describe('end-to-end PR workflow (processFriendLinkPr)', () => {
  const validJson = JSON.stringify({
    name: 'Bob Site',
    url: 'https://bob.example.com/',
    description: 'Bob writes code.',
    avatar: 'https://bob.example.com/avatar.png',
    backlink: 'https://bob.example.com/friends/',
  });

  const healthyFetch = createMockFetch({
    'https://bob.example.com/': { status: 200, headers: { 'content-type': 'text/html' }, body: 'hi' },
    'https://bob.example.com/avatar.png': { status: 200, headers: { 'content-type': 'image/png' }, body: 'img' },
    'https://bob.example.com/friends/': {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<a href="https://blog.srprolin.com">SrP-BloG</a>',
    },
  });

  const silent = { info() {}, warn() {}, error() {} };

  test('auto-merges pure single-file friend addition when all checks pass', async () => {
    const api = createMockGitHubApi({
      filesByRef: {
        main: {},
        'head-sha-1': { 'content/friends/Bob_Site.json': validJson },
      },
      pulls: {
        20: {
          number: 20,
          state: 'open',
          draft: false,
          title: 'add my blog',
          head: { ref: 'add-bob', sha: 'head-sha-1', repo: { owner: { login: 'bob' }, name: 'SrP-BloG' } },
          base: { ref: 'main', sha: 'main' },
          labels: [],
        },
      },
      pullFiles: {
        20: [{ filename: 'content/friends/Bob_Site.json', status: 'added' }],
      },
    });
    api.state.issues[20] = api.state.pulls[20];

    const res = await processFriendLinkPr({
      api,
      eventName: 'pull_request_target',
      payload: { pull_request: { number: 20 } },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });

    assert.equal(res.action, 'merged');
    assert.equal(api.state.mergedPulls.length, 1);
    assert.equal(api.state.mergedPulls[0].opts.sha, 'head-sha-1');
    // Fork branch must NOT be deleted in upstream repo.
    assert.equal(api.state.deletedRefs.length, 0);
    // Title normalized
    assert.equal(api.state.pulls[20].title, 'friend: Bob Site');
  });

  test('blocks auto-merge when PR piggybacks files outside content/friends/', async () => {
    const api = createMockGitHubApi({
      filesByRef: {
        main: {},
        'head-sha-2': { 'content/friends/Bob_Site.json': validJson },
      },
      pulls: {
        21: {
          number: 21,
          state: 'open',
          draft: false,
          title: 'sneaky pr',
          head: { ref: 'evil', sha: 'head-sha-2', repo: { owner: { login: 'attacker' }, name: 'SrP-BloG' } },
          base: { ref: 'main', sha: 'main' },
          labels: [],
        },
      },
      pullFiles: {
        21: [
          { filename: 'content/friends/Bob_Site.json', status: 'added' },
          { filename: '.github/workflows/deploy.yml', status: 'modified' },
        ],
      },
    });
    api.state.issues[21] = api.state.pulls[21];

    const res = await processFriendLinkPr({
      api,
      eventName: 'pull_request_target',
      payload: { pull_request: { number: 21 } },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });

    assert.equal(res.action, 'passed_manual_merge');
    assert.equal(api.state.mergedPulls.length, 0);
    assert.ok(api.state.comments[21][0].body.includes('Auto-merge skipped'));
  });

  test('blocks auto-merge when PR modifies an existing friend file', () => {
    const gate = evaluateAutoMergeGate({
      pr: { state: 'open', draft: false },
      outsideFiles: [],
      removedFriendFiles: [],
      invalidFriendFiles: [],
      activeFriendFiles: [{ path: 'content/friends/Existing.json', status: 'modified' }],
      allPassed: true,
    });
    assert.equal(gate.allowed, false);
    assert.match(gate.reason, /modifies an existing friend file/i);
  });

  test('fails validation and does NOT auto-merge when avatar is unreachable even if backlink passes', async () => {
    const brokenAvatarFetch = createMockFetch({
      'https://bob.example.com/': { status: 200, headers: { 'content-type': 'text/html' }, body: 'hi' },
      'https://bob.example.com/avatar.png': { status: 404, headers: { 'content-type': 'text/plain' } },
      'https://bob.example.com/friends/': {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<a href="https://blog.srprolin.com/">SrP-BloG</a>',
      },
    });

    const api = createMockGitHubApi({
      filesByRef: {
        main: {},
        'head-sha-3': { 'content/friends/Bob_Site.json': validJson },
      },
      pulls: {
        22: {
          number: 22,
          state: 'open',
          draft: false,
          title: 'bob',
          head: { ref: 'bob', sha: 'head-sha-3', repo: { owner: { login: 'bob' }, name: 'SrP-BloG' } },
          base: { ref: 'main', sha: 'main' },
          labels: [],
        },
      },
      pullFiles: {
        22: [{ filename: 'content/friends/Bob_Site.json', status: 'added' }],
      },
    });
    api.state.issues[22] = api.state.pulls[22];

    const res = await processFriendLinkPr({
      api,
      eventName: 'pull_request_target',
      payload: { pull_request: { number: 22 } },
      siteBase: SITE_BASE,
      fetchImpl: brokenAvatarFetch,
      logger: silent,
    });

    assert.equal(res.action, 'validation_failed');
    assert.equal(api.state.mergedPulls.length, 0);
    const labelNames = api.state.pulls[22].labels.map((l) => l.name);
    assert.ok(labelNames.includes(LABELS.AVATAR_BAD));
    assert.ok(labelNames.includes(LABELS.BACKLINK_VERIFIED));
    assert.ok(!labelNames.includes(LABELS.ALL_OK));
    assert.ok(api.state.comments[22][0].body.includes('validation failed'));
    // Ensure horizontal rule has a blank line before it (never parsed as Markdown Setext H2 heading).
    assert.ok(api.state.comments[22][0].body.includes('\n\n---\n'));
  });

  test('blocks PR deleting a friend link file', async () => {
    const api = createMockGitHubApi({
      pulls: {
        23: {
          number: 23,
          state: 'open',
          draft: false,
          title: 'delete friend',
          head: { ref: 'del', sha: 'head-sha-4', repo: { owner: { login: 'x' }, name: 'SrP-BloG' } },
          base: { ref: 'main', sha: 'main' },
          labels: [],
        },
      },
      pullFiles: {
        23: [{ filename: 'content/friends/AcoFork_Blog.json', status: 'removed' }],
      },
    });
    api.state.issues[23] = api.state.pulls[23];

    const res = await processFriendLinkPr({
      api,
      eventName: 'pull_request_target',
      payload: { pull_request: { number: 23 } },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });

    assert.equal(res.action, 'blocked');
    assert.equal(api.state.mergedPulls.length, 0);
  });

  test('Issue workflow degrades gracefully to manual merge when auto-merge returns 403', async () => {
    const api = createMockGitHubApi({
      issues: {
        30: {
          number: 30,
          state: 'open',
          title: '[Friend Link] Bob Site',
          body: [
            '### Site Name',
            'Bob Site',
            '### Site URL',
            'https://bob.example.com/',
            '### Description',
            'Bob writes code.',
            '### Avatar URL',
            'https://bob.example.com/avatar.png',
            '### Backlink URL',
            'https://bob.example.com/friends/',
          ].join('\n'),
          user: { id: 10, login: 'bob' },
          labels: [{ name: LABELS.FRIEND }],
        },
      },
      mergeBehavior() {
        return new GitHubApiError('Resource not accessible by integration', { status: 403 });
      },
    });

    const res = await processFriendLinkIssue({
      api,
      eventName: 'issues',
      payload: { issue: api.state.issues[30] },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });

    assert.equal(res.action, 'pr_created_manual_merge');
    assert.equal(api.state.createdPulls.length, 1);
    assert.equal(api.state.mergedPulls.length, 0);
    assert.ok(api.state.comments[30][0].body.includes('awaiting manual merge'));
    assert.ok(api.state.comments[30][0].body.includes('Resource not accessible by integration'));
  });

  test('PR /recheck comment triggers re-validation and auto-merges same-repo PR with branch cleanup', async () => {
    const api = createMockGitHubApi({
      filesByRef: {
        main: {},
        'head-sha-same': { 'content/friends/Bob_Site.json': validJson },
      },
      pulls: {
        24: {
          number: 24,
          state: 'open',
          draft: false,
          title: 'friend: Bob Site',
          user: { id: 42, login: 'bob' },
          head: { ref: 'feat/bob', sha: 'head-sha-same', repo: { owner: { login: 'RolinShmily' }, name: 'SrP-BloG' } },
          base: { ref: 'main', sha: 'main' },
          labels: [{ name: LABELS.FRIEND }],
        },
      },
      pullFiles: {
        24: [{ filename: 'content/friends/Bob_Site.json', status: 'added' }],
      },
    });
    api.state.issues[24] = api.state.pulls[24];

    const res = await processFriendLinkPr({
      api,
      eventName: 'issue_comment',
      payload: {
        issue: { number: 24, pull_request: { url: '...' }, user: { id: 42, login: 'bob' } },
        comment: { id: 900, body: '  /recheck  ', user: { id: 42, login: 'bob', type: 'User' }, author_association: 'NONE' },
      },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });

    assert.equal(res.action, 'merged');
    assert.deepEqual(api.state.deletedRefs, ['heads/feat/bob']);
    assert.equal(api.state.reactions.length, 1);
  });

  test('workflow_run resolves Fork PR by head owner/branch + head_sha and skips stale head_sha runs', async () => {
    const api = createMockGitHubApi({
      filesByRef: {
        main: {},
        'fork-sha-new': { 'content/friends/Bob_Site.json': validJson },
      },
      pulls: {
        25: {
          number: 25,
          state: 'open',
          draft: false,
          title: 'add bob from fork',
          head: { ref: 'main', sha: 'fork-sha-new', repo: { owner: { login: 'bob-fork' }, name: 'SrP-BloG' } },
          base: { ref: 'main', sha: 'main' },
          labels: [],
        },
      },
      pullFiles: {
        25: [{ filename: 'content/friends/Bob_Site.json', status: 'added' }],
      },
    });
    api.state.issues[25] = api.state.pulls[25];

    // Stale run with old head_sha must be skipped cleanly.
    const stale = await processFriendLinkPr({
      api,
      eventName: 'workflow_run',
      payload: {
        workflow_run: {
          head_sha: 'fork-sha-old',
          head_branch: 'main',
          head_repository: { owner: { login: 'bob-fork' } },
          pull_requests: [{ number: 25 }],
        },
      },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });
    assert.equal(stale.action, 'skipped');
    assert.equal(stale.reason, 'stale_head_sha');

    // Fork workflow_run with empty `pull_requests: []` resolves PR #25 via head owner/branch + head_sha and auto-merges!
    const fresh = await processFriendLinkPr({
      api,
      eventName: 'workflow_run',
      payload: {
        workflow_run: {
          head_sha: 'fork-sha-new',
          head_branch: 'main',
          head_repository: { owner: { login: 'bob-fork' } },
          pull_requests: [],
        },
      },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });
    assert.equal(fresh.action, 'merged');
    assert.equal(api.state.mergedPulls.length, 1);
    assert.equal(api.state.mergedPulls[0].opts.sha, 'fork-sha-new');
    // Fork branch must never be deleted in upstream repo.
    assert.equal(api.state.deletedRefs.length, 0);
  });

  test('blocks PR introducing case-insensitive filename collision (e.g. bob_site.json vs Bob_Site.json)', async () => {
    const api = createMockGitHubApi({
      filesByRef: {
        main: {
          'content/friends/Bob_Site.json': JSON.stringify({
            name: 'Existing Bob',
            url: 'https://oldbob.example.org/',
            description: 'Existing',
            avatar: 'https://oldbob.example.org/a.png',
          }),
        },
        'head-case': {
          'content/friends/bob_site.json': `\uFEFF${validJson}`,
        },
      },
      pulls: {
        26: {
          number: 26,
          state: 'open',
          draft: false,
          title: 'case collision',
          head: { ref: 'case', sha: 'head-case', repo: { owner: { login: 'bob' }, name: 'SrP-BloG' } },
          base: { ref: 'main', sha: 'main' },
          labels: [],
        },
      },
      pullFiles: {
        26: [{ filename: 'content/friends/bob_site.json', status: 'added' }],
      },
    });
    api.state.issues[26] = api.state.pulls[26];

    const res = await processFriendLinkPr({
      api,
      eventName: 'workflow_run',
      payload: { workflow_run: { head_sha: 'head-case', pull_requests: [{ number: 26 }] } },
      siteBase: SITE_BASE,
      fetchImpl: healthyFetch,
      logger: silent,
    });

    assert.equal(res.action, 'blocked');
    assert.equal(res.reason, 'case_collision');
    assert.equal(api.state.mergedPulls.length, 0);
  });
});
