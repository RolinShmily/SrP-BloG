import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  LABELS,
  extractSiteUrlFromSource,
  readLocalSiteUrl,
} from './constants.mjs';
import { GitHubApi, GitHubApiError } from './github-api.mjs';
import { computeValidationLabels, extractLastFingerprint } from './messages.mjs';
import { processFriendLinkIssue, resolveUniqueFriendFilePath } from './process-issue.mjs';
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

function createMockGitHubApi({
  owner = 'RolinShmily',
  repo = 'SrP-BloG',
  defaultBranch = 'main',
  filesByRef = {},
  issues = {},
  pulls = {},
  pullFiles = {},
  comments = {},
  createPullError = null,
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
    updatedPulls: [],
    commits: [],
    nextPrNumber: 100,
    createPullError,
  };

  return {
    owner: state.owner,
    repo: state.repo,
    state,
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
    async getContent(dirPath, { ref = state.defaultBranch } = {}) {
      const bucket = state.filesByRef[ref] || {};
      const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
      return Object.keys(bucket)
        .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map((p) => ({ type: 'file', path: p, name: p.slice(prefix.length) }));
    },
    async getTextFile(filePath, { ref = state.defaultBranch } = {}) {
      const bucket = state.filesByRef[ref] || {};
      if (!(filePath in bucket)) {
        throw new GitHubApiError(`Not Found: ${filePath}@${ref}`, { status: 404 });
      }
      return { sha: `sha-${filePath}`, content: bucket[filePath] };
    },
    async createOrUpdateFile({ path: filePath, content, branch, message }) {
      if (!state.filesByRef[branch]) state.filesByRef[branch] = {};
      state.filesByRef[branch][filePath] = content;
      const newSha = `commit-${branch}-${state.commits.length + 1}`;
      state.refs[`heads/${branch}`] = newSha;
      state.commits.push({ path: filePath, branch, message, content });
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
      if (state.createPullError) throw state.createPullError;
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
  };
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

  test('handles `_No response_`, Markdown link wrappers, BOM and zero-width characters', () => {
    const body = '### Site Name\n\n_No response_\n\n### Site URL\n\n[Blog](https://example.com)';
    const parsed = extractIssueFriendData(body);
    assert.equal(parsed.name, '');
    assert.equal(parsed.url, 'https://example.com');

    assert.equal(unwrapMarkdownUrl('`https://example.com/`'), 'https://example.com/');
    assert.equal(unwrapMarkdownUrl('<https://example.com/friends>'), 'https://example.com/friends');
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

describe('HTML backlink detection, reachability & redirect security', () => {
  test('findBacklinkInHtml matches real <a> links and ignores comments & spoofed domains', () => {
    assert.equal(findBacklinkInHtml('<a class="card" href="https://blog.srprolin.com/">SrP</a>', SITE_BASE).found, true);
    assert.equal(findBacklinkInHtml("<a href='https://blog.srprolin.com'>SrP</a>", SITE_BASE).found, true);
    assert.equal(findBacklinkInHtml('<!-- <a href="https://blog.srprolin.com/">commented out</a> -->', SITE_BASE).found, false);
    assert.equal(findBacklinkInHtml('<a href="https://evil-blog.srprolin.com/">Spoof</a>', SITE_BASE).found, false);
    assert.equal(findBacklinkInHtml('<a href="https://evil.com/?ref=https://blog.srprolin.com">Query</a>', SITE_BASE).found, false);
  });

  test('checkUrlReachability rejects text/html when checking avatar URLs', async () => {
    const mockFetch = createMockFetch({
      'https://alice.example.com/avatar.png': { status: 200, headers: { 'content-type': 'image/png' } },
      'https://alice.example.com/soft404.png': { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    });

    const okRes = await checkUrlReachability('https://alice.example.com/avatar.png', { rejectHtml: true, fetchImpl: mockFetch });
    assert.equal(okRes.ok, true);

    const htmlRes = await checkUrlReachability('https://alice.example.com/soft404.png', { rejectHtml: true, fetchImpl: mockFetch });
    assert.equal(htmlRes.ok, false);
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

    const ssrf = await checkUrlReachability('https://ssrf.example.com/', { fetchImpl: mockFetch, delayFn: async () => {} });
    assert.equal(ssrf.ok, false);
    assert.match(ssrf.error, /Redirect target/i);

    const flaky = await checkUrlReachability('https://flaky.example.com/', { fetchImpl: mockFetch, delayFn: async () => {} });
    assert.equal(flaky.ok, true);
    assert.equal(transientCalls, 2);
  });
});

describe('label synchronization', () => {
  test('computeValidationLabels & GitHubApi.syncLabels accurately replace stale unreachable labels', async () => {
    const passPlan = computeValidationLabels([
      { siteCheck: { ok: true }, avatarCheck: { ok: true }, backlinkCheck: { ok: true } },
    ]);
    assert.ok(passPlan.add.includes(LABELS.ALL_OK));
    assert.ok(passPlan.remove.includes(LABELS.AVATAR_BAD));

    const requests = [];
    const mockFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = new URL(url);
      requests.push({ method, path: u.pathname });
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
    assert.ok(requests.some((r) => r.method === 'DELETE' && r.path.endsWith(encodeURIComponent(LABELS.AVATAR_BAD))));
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

  const silent = { info() {}, warn() {}, error() {} };

  test('fails on Issue without creating branch/PR, deduplicates opened+labeled, then creates PR (no auto-merge) on /recheck', async () => {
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

    // 1. Initial failure: no branch/PR created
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
    assert.ok(extractLastFingerprint(api.state.comments[12]));
    assert.ok(api.state.comments[12][0].body.includes('\n\n---\n'));

    // 2. Simultaneous labeled event deduplicated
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

    // 3. Stranger `/recheck` ignored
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

    // 4. Author adds backlink & replies `/recheck` -> passes, avoids filename collision, creates PR for manual merge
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
    assert.equal(recheck.action, 'pr_created');
    assert.equal(recheck.filePath, 'content/friends/Alice_Blog-12.json');
    assert.equal(api.state.createdPulls.length, 1);
    assert.equal(api.state.pulls[100].state, 'open');
    assert.ok(api.state.pulls[100].body.includes('Closes #12'));
    assert.ok(api.state.pulls[100].labels.some((l) => l.name === LABELS.BACKLINK_VERIFIED));
    assert.ok(api.state.comments[12][1].body.includes('#100'));
    assert.ok(api.state.comments[12][1].body.includes('等待站长人工合并'));

    // 5. Editing Issue after PR creation updates the existing open PR instead of opening a duplicate PR
    api.state.pullFiles[100] = [{ filename: 'content/friends/Alice_Blog-12.json', status: 'added' }];
    api.state.issues[12].body = validBody.replace('Linux & Rust.', 'Linux, Rust & Nix.');
    const edited = await processFriendLinkIssue({
      api,
      eventName: 'issues',
      payload: { issue: api.state.issues[12] },
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      logger: silent,
    });
    assert.equal(edited.action, 'pr_updated');
    assert.equal(api.state.createdPulls.length, 1);
    assert.equal(api.state.updatedPulls.length, 1);
    assert.equal(api.state.commits.length, 2);
  });

  test('falls back gracefully with formatted JSON when PR creation API throws', async () => {
    const mockFetch = createMockFetch({
      'https://alice.example.com/': { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
      'https://alice.example.com/avatar.png': { status: 200, headers: { 'content-type': 'image/png' }, body: 'img' },
      'https://alice.example.com/friends/': {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<a href="https://blog.srprolin.com/">SrP</a>',
      },
    });

    const api = createMockGitHubApi({
      issues: {
        15: {
          number: 15,
          state: 'open',
          title: '[Friend Link] Alice Blog',
          body: validBody,
          user: { id: 99, login: 'alice' },
          labels: [{ name: LABELS.FRIEND }],
        },
      },
      createPullError: new GitHubApiError('GitHub Actions is not permitted to create pull requests', { status: 403 }),
    });

    const res = await processFriendLinkIssue({
      api,
      eventName: 'issues',
      payload: { issue: api.state.issues[15] },
      siteBase: SITE_BASE,
      fetchImpl: mockFetch,
      logger: silent,
    });
    assert.equal(res.action, 'pr_creation_failed');
    assert.ok(api.state.comments[15][0].body.includes('```json'));
  });
});
