import { LABEL_COLORS } from './constants.mjs';

const GITHUB_API_BASE = 'https://api.github.com';

export class GitHubApiError extends Error {
  constructor(message, { status, method, path, data } = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.method = method;
    this.path = path;
    this.data = data;
  }
}

/**
 * Encodes each path segment individually so slashes are preserved for GitHub Contents API.
 */
export function encodeRepoPath(filePath) {
  return String(filePath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Minimal zero-dependency GitHub REST API client backed by Node 22+ native fetch.
 */
export class GitHubApi {
  constructor({ token, owner, repo, apiBase = GITHUB_API_BASE, fetchImpl = globalThis.fetch }) {
    if (!token) throw new Error('GitHubApi requires a non-empty token');
    if (!owner || !repo) throw new Error('GitHubApi requires owner and repo');
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.fetch = fetchImpl;
  }

  withToken(token) {
    return new GitHubApi({
      token,
      owner: this.owner,
      repo: this.repo,
      apiBase: this.apiBase,
      fetchImpl: this.fetch,
    });
  }

  async request(method, apiPath, { query, body } = {}) {
    const url = new URL(`${this.apiBase}${apiPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }

    const headers = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${this.token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'srp-blog-friend-link-bot/2.0',
    };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const res = await this.fetch(url.toString(), {
      method,
      headers,
      body: payload,
    });

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const msg =
        (data && typeof data === 'object' && data.message) ||
        `GitHub API ${method} ${apiPath} failed with HTTP ${res.status}`;
      throw new GitHubApiError(msg, { status: res.status, method, path: apiPath, data });
    }

    return data;
  }

  async paginate(apiPath, { query = {}, perPage = 100 } = {}) {
    const items = [];
    let page = 1;
    for (;;) {
      const batch = await this.request('GET', apiPath, {
        query: { ...query, per_page: perPage, page },
      });
      if (!Array.isArray(batch) || batch.length === 0) break;
      items.push(...batch);
      if (batch.length < perPage) break;
      page += 1;
    }
    return items;
  }

  // --- Repository & Git ---

  getRepo() {
    return this.request('GET', `/repos/${this.owner}/${this.repo}`);
  }

  getRef(ref) {
    return this.request('GET', `/repos/${this.owner}/${this.repo}/git/ref/${ref}`);
  }

  createRef(ref, sha) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/git/refs`, {
      body: { ref, sha },
    });
  }

  async deleteRef(ref) {
    try {
      await this.request('DELETE', `/repos/${this.owner}/${this.repo}/git/refs/${ref}`);
      return true;
    } catch (err) {
      if (err?.status === 404 || err?.status === 422) return false;
      throw err;
    }
  }

  getContent(filePath, { ref, owner = this.owner, repo = this.repo } = {}) {
    return this.request('GET', `/repos/${owner}/${repo}/contents/${encodeRepoPath(filePath)}`, {
      query: ref ? { ref } : undefined,
    });
  }

  async getTextFile(filePath, { ref, owner = this.owner, repo = this.repo } = {}) {
    const data = await this.getContent(filePath, { ref, owner, repo });
    if (Array.isArray(data) || !data?.content) {
      throw new Error(`Invalid file content response for ${filePath}`);
    }
    return {
      sha: data.sha,
      content: Buffer.from(data.content, data.encoding || 'base64').toString('utf8'),
    };
  }

  createOrUpdateFile({ path: filePath, message, content, branch, sha }) {
    const encoded = Buffer.from(content, 'utf8').toString('base64');
    return this.request('PUT', `/repos/${this.owner}/${this.repo}/contents/${encodeRepoPath(filePath)}`, {
      body: {
        message,
        content: encoded,
        branch,
        ...(sha ? { sha } : {}),
      },
    });
  }

  // --- Issues, Comments, Reactions & Labels ---

  getIssue(issueNumber) {
    return this.request('GET', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}`);
  }

  listIssueComments(issueNumber) {
    return this.paginate(`/repos/${this.owner}/${this.repo}/issues/${issueNumber}/comments`);
  }

  createIssueComment(issueNumber, body) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/comments`, {
      body: { body },
    });
  }

  async createCommentReaction(commentId, content) {
    try {
      return await this.request(
        'POST',
        `/repos/${this.owner}/${this.repo}/issues/comments/${commentId}/reactions`,
        { body: { content } },
      );
    } catch {
      // Reaction is purely cosmetic; never block the pipeline.
      return null;
    }
  }

  async ensureLabel(name) {
    try {
      await this.request('GET', `/repos/${this.owner}/${this.repo}/labels/${encodeURIComponent(name)}`);
    } catch (err) {
      if (err?.status !== 404) throw err;
      try {
        await this.request('POST', `/repos/${this.owner}/${this.repo}/labels`, {
          body: { name, color: LABEL_COLORS[name] || 'ededed' },
        });
      } catch (createErr) {
        // Ignore race condition if another run created the same label concurrently.
        if (createErr?.status !== 422) throw createErr;
      }
    }
  }

  /**
   * Synchronizes labels accurately: adds missing labels in `add` and removes present labels in `remove`
   * (excluding any label also listed in `add`). Never short-circuits partially.
   */
  async syncLabels(issueNumber, { add = [], remove = [] } = {}) {
    const addSet = new Set(add.filter(Boolean));
    const removeSet = new Set(remove.filter(Boolean));
    for (const label of addSet) removeSet.delete(label);

    for (const label of addSet) {
      await this.ensureLabel(label);
    }

    const issue = await this.getIssue(issueNumber);
    const currentLabels = new Set((issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));

    const toRemove = [...removeSet].filter((name) => currentLabels.has(name));
    for (const name of toRemove) {
      try {
        await this.request(
          'DELETE',
          `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/labels/${encodeURIComponent(name)}`,
        );
      } catch (err) {
        if (err?.status !== 404) throw err;
      }
    }

    const toAdd = [...addSet].filter((name) => !currentLabels.has(name));
    if (toAdd.length > 0) {
      await this.request('POST', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/labels`, {
        body: { labels: toAdd },
      });
    }

    return { added: toAdd, removed: toRemove };
  }

  // --- Pull Requests ---

  getPull(pullNumber) {
    return this.request('GET', `/repos/${this.owner}/${this.repo}/pulls/${pullNumber}`);
  }

  listPulls({ head, state = 'all' } = {}) {
    return this.paginate(`/repos/${this.owner}/${this.repo}/pulls`, {
      query: { head, state },
    });
  }

  listPullFiles(pullNumber) {
    return this.paginate(`/repos/${this.owner}/${this.repo}/pulls/${pullNumber}/files`);
  }

  createPull({ title, head, base, body }) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/pulls`, {
      body: { title, head, base, body },
    });
  }

  updatePull(pullNumber, patch) {
    return this.request('PATCH', `/repos/${this.owner}/${this.repo}/pulls/${pullNumber}`, {
      body: patch,
    });
  }

  mergePull(pullNumber, { sha, mergeMethod = 'squash', commitTitle, commitMessage } = {}) {
    return this.request('PUT', `/repos/${this.owner}/${this.repo}/pulls/${pullNumber}/merge`, {
      body: {
        merge_method: mergeMethod,
        ...(sha ? { sha } : {}),
        ...(commitTitle ? { commit_title: commitTitle } : {}),
        ...(commitMessage ? { commit_message: commitMessage } : {}),
      },
    });
  }

  // --- Actions ---

  dispatchWorkflow(workflowFile, ref) {
    return this.request(
      'POST',
      `/repos/${this.owner}/${this.repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
      { body: { ref } },
    );
  }
}
