import crypto from 'node:crypto';
import {
  BACKLINK_TIMEOUT_MS,
  BOT_USER_AGENT,
  DEFAULT_SITE_URL,
  FETCH_TIMEOUT_MS,
  FORBIDDEN_FIELDS,
  FRIENDS_DIR,
  MAX_DESCRIPTION_LENGTH,
  MAX_FILENAME_LENGTH,
  MAX_HTML_BYTES,
  MAX_NAME_LENGTH,
  REQUIRED_FIELDS,
} from './constants.mjs';

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Strips UTF-8 BOM and zero-width invisible characters frequently introduced by copy-pasting from chat/editors.
 */
export function stripInvisibleChars(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

/**
 * Parses JSON text safely after stripping an optional leading UTF-8 BOM.
 */
export function parseJsonText(raw) {
  const cleaned = typeof raw === 'string' ? raw.replace(/^\uFEFF/, '') : '';
  return JSON.parse(cleaned);
}

/**
 * Unwraps common Markdown link wrappers in Issue form URL inputs:
 *   `https://example.com`, <https://example.com>, [text](https://example.com)
 */
export function unwrapMarkdownUrl(raw) {
  let s = stripInvisibleChars(raw);
  if (!s) return '';
  if ((s.startsWith('`') && s.endsWith('`')) || (s.startsWith('<') && s.endsWith('>'))) {
    s = s.slice(1, -1).trim();
  }
  const mdLink = s.match(/^\[[^\]]*\]\((https?:\/\/[^\s)]+)\)$/i);
  if (mdLink) return mdLink[1].trim();
  return s;
}

/**
 * Decodes percent-encoded file paths returned by GitHub API (e.g. CJK filenames).
 */
export function decodeRepoPath(filePath) {
  if (!isNonEmptyString(filePath)) return filePath;
  if (!/%[0-9A-Fa-f]{2}/.test(filePath)) return filePath;
  try {
    return decodeURIComponent(filePath);
  } catch {
    return filePath;
  }
}

/**
 * Checks whether a decoded path is a direct child JSON file of `content/friends/`.
 * Rejects subdirectories, path traversal (`..`), and non-.json suffixes.
 */
export function isDirectFriendJsonPath(rawPath) {
  const p = decodeRepoPath(rawPath);
  if (!isNonEmptyString(p) || !p.startsWith(FRIENDS_DIR)) return false;
  const rel = p.slice(FRIENDS_DIR.length);
  if (!rel || rel.includes('/') || rel.includes('\\') || rel === '..' || rel === '.') return false;
  return rel.toLowerCase().endsWith('.json') && rel.length > '.json'.length;
}

/**
 * Sanitizes a site name into a safe cross-platform filename stem (without `.json`).
 */
export function sanitizeFileStem(name, fallback) {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_FILENAME_LENGTH);
  return cleaned || fallback;
}

/**
 * Detects whether an issue uses the English template.
 */
export function detectIssueLanguage(issue) {
  const labels = (issue?.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  if (labels.includes('lang:en')) return 'en';
  if (typeof issue?.title === 'string' && /\[Friend Link\]/i.test(issue.title)) return 'en';
  if (typeof issue?.body === 'string' && /^###\s+Site Name\b/m.test(issue.body)) return 'en';
  return 'zh';
}

/**
 * Parses GitHub Issue Form sections (`### Heading\n\nValue`) without breaking on `#` inside values
 * (such as `C#` or URL fragments `#section`).
 */
export function parseIssueFormSections(body) {
  const sections = new Map();
  if (typeof body !== 'string' || !body.trim()) return sections;

  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let currentHeader = null;
  let buffer = [];

  const flush = () => {
    if (currentHeader === null) return;
    const raw = buffer.join('\n').trim();
    const val = raw && raw !== '_No response_' ? raw : '';
    sections.set(currentHeader.toLowerCase(), val);
  };

  for (const line of lines) {
    const headingMatch = line.match(/^###\s+(.+?)\s*$/);
    if (headingMatch) {
      flush();
      currentHeader = headingMatch[1].trim();
      buffer = [];
    } else if (currentHeader !== null) {
      buffer.push(line);
    }
  }
  flush();

  return sections;
}

export function extractIssueFriendData(body) {
  const sections = parseIssueFormSections(body);
  const pick = (...headers) => {
    for (const h of headers) {
      const value = sections.get(h.toLowerCase());
      if (value) return value;
    }
    return '';
  };

  const name = stripInvisibleChars(pick('站点名称', 'Site Name'));
  const url = unwrapMarkdownUrl(pick('站点链接', 'Site URL'));
  const description = stripInvisibleChars(pick('站点描述', 'Description'));
  const avatar = unwrapMarkdownUrl(pick('站点头像', 'Avatar URL'));
  const backlink = unwrapMarkdownUrl(pick('回链地址', 'Backlink URL'));

  const data = { name, url, description, avatar };
  if (backlink) data.backlink = backlink;
  return data;
}

/**
 * Produces a canonical JSON string for a validated friend entry.
 */
export function formatFriendJson(entry) {
  const normalized = {
    name: String(entry.name).trim(),
    url: String(entry.url).trim(),
    description: String(entry.description).trim(),
    avatar: String(entry.avatar).trim(),
  };
  if (isNonEmptyString(entry.backlink)) {
    normalized.backlink = String(entry.backlink).trim();
  }
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

/**
 * Computes a short SHA-256 fingerprint for deduplicating repeated triggers with identical inputs.
 */
export function computeFingerprint(input) {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16);
}

/**
 * Checks whether a hostname points to localhost or a private/link-local IP literal.
 */
export function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true;
  }

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  // Must contain a dot for public hostnames (reject single-label internal hosts).
  if (!host.includes('.') && !host.includes(':')) return true;
  return false;
}

/**
 * Parses and validates a public absolute http(s) URL.
 */
export function parsePublicHttpUrl(raw) {
  if (!isNonEmptyString(raw)) return { ok: false, reason: 'empty' };
  const trimmed = raw.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials_not_allowed' };
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    return { ok: false, reason: 'private_host' };
  }
  return { ok: true, url: parsed, href: parsed.toString() };
}

export function normalizeUrlKey(raw) {
  const parsed = parsePublicHttpUrl(raw);
  if (!parsed.ok) return null;
  return parsed.href.replace(/\/+$/, '').toLowerCase();
}

export function normalizeNameKey(raw) {
  return isNonEmptyString(raw) ? raw.trim().toLowerCase() : null;
}

export function stripWww(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '');
}

/**
 * Checks whether `backlinkHost` belongs to the same site as `siteHost`.
 * Allows exact match or a `www.` apex/subdomain pair (safe against multi-tenant hosts like *.github.io).
 */
export function isSameSiteHost(siteHost, backlinkHost) {
  const a = String(siteHost || '').toLowerCase();
  const b = String(backlinkHost || '').toLowerCase();
  if (!a || !b) return false;
  return a === b || stripWww(a) === stripWww(b);
}

/**
 * Validates static schema, field constraints, self-link prevention, and global uniqueness.
 */
export function validateFriendSchema(entry, {
  siteBase = DEFAULT_SITE_URL,
  existingEntries = [],
  requireBacklink = true,
  currentPath = '',
} = {}) {
  const errors = [];

  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      ok: false,
      errors: [{ code: 'not_object', message: 'Must be a single JSON object (not an array).' }],
      normalized: null,
    };
  }

  for (const forbidden of FORBIDDEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(entry, forbidden)) {
      errors.push({
        code: 'forbidden_field',
        field: forbidden,
        message: `Forbidden field '${forbidden}' is not allowed.`,
      });
    }
  }

  for (const field of REQUIRED_FIELDS) {
    if (!isNonEmptyString(entry[field])) {
      errors.push({
        code: 'missing_field',
        field,
        message: `Missing required field '${field}'.`,
      });
    }
  }

  const name = isNonEmptyString(entry.name) ? stripInvisibleChars(entry.name) : '';
  const description = isNonEmptyString(entry.description) ? stripInvisibleChars(entry.description) : '';
  const rawUrl = isNonEmptyString(entry.url) ? stripInvisibleChars(entry.url) : '';
  const rawAvatar = isNonEmptyString(entry.avatar) ? stripInvisibleChars(entry.avatar) : '';
  const rawBacklink = isNonEmptyString(entry.backlink) ? stripInvisibleChars(entry.backlink) : '';

  if (name) {
    if (/[\r\n]/.test(name)) {
      errors.push({ code: 'invalid_name', field: 'name', message: "'name' must be a single line." });
    }
    if (name.length > MAX_NAME_LENGTH) {
      errors.push({
        code: 'name_too_long',
        field: 'name',
        message: `'name' exceeds ${MAX_NAME_LENGTH} characters (got ${name.length}).`,
      });
    }
  }

  if (description && description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push({
      code: 'description_too_long',
      field: 'description',
      message: `'description' exceeds ${MAX_DESCRIPTION_LENGTH} characters (got ${description.length}).`,
    });
  }

  const parsedUrl = rawUrl ? parsePublicHttpUrl(rawUrl) : null;
  if (rawUrl && !parsedUrl.ok) {
    errors.push({
      code: 'invalid_url',
      field: 'url',
      detail: parsedUrl.reason,
      message: `'url' must be a valid public http(s) URL (${rawUrl}).`,
    });
  }

  const parsedAvatar = rawAvatar ? parsePublicHttpUrl(rawAvatar) : null;
  if (rawAvatar && !parsedAvatar.ok) {
    errors.push({
      code: 'invalid_avatar',
      field: 'avatar',
      detail: parsedAvatar.reason,
      message: `'avatar' must be a valid public http(s) URL (${rawAvatar}).`,
    });
  }

  const parsedBacklink = rawBacklink ? parsePublicHttpUrl(rawBacklink) : null;
  if (requireBacklink && !rawBacklink) {
    errors.push({
      code: 'missing_backlink',
      field: 'backlink',
      message: "Missing required field 'backlink' (URL of your page containing our link).",
    });
  } else if (rawBacklink && !parsedBacklink.ok) {
    errors.push({
      code: 'invalid_backlink',
      field: 'backlink',
      detail: parsedBacklink.reason,
      message: `'backlink' must be a valid public http(s) URL (${rawBacklink}).`,
    });
  }

  const selfParsed = parsePublicHttpUrl(siteBase);
  const selfHost = selfParsed.ok ? selfParsed.url.hostname.toLowerCase() : new URL(DEFAULT_SITE_URL).hostname.toLowerCase();

  if (parsedUrl?.ok && parsedUrl.url.hostname.toLowerCase() === selfHost) {
    errors.push({
      code: 'self_url',
      field: 'url',
      message: `'url' cannot point to this blog (${siteBase}).`,
    });
  }

  if (parsedBacklink?.ok && parsedBacklink.url.hostname.toLowerCase() === selfHost) {
    errors.push({
      code: 'self_backlink',
      field: 'backlink',
      message: `'backlink' cannot point to this blog (${siteBase}).`,
    });
  }

  if (parsedUrl?.ok && parsedBacklink?.ok) {
    if (!isSameSiteHost(parsedUrl.url.hostname, parsedBacklink.url.hostname)) {
      errors.push({
        code: 'backlink_host_mismatch',
        field: 'backlink',
        message: `'backlink' host (${parsedBacklink.url.hostname}) must match 'url' host (${parsedUrl.url.hostname}).`,
      });
    }
  }

  // Global uniqueness checks (aligned with scripts/verify-content.ts).
  const candidateUrlKey = parsedUrl?.ok ? parsedUrl.href.replace(/\/+$/, '').toLowerCase() : null;
  const candidateNameKey = normalizeNameKey(name);

  for (const existing of existingEntries) {
    if (currentPath && existing.path === currentPath) continue;
    if (!existing.data || typeof existing.data !== 'object') continue;

    if (candidateUrlKey) {
      const existingUrlKey = normalizeUrlKey(existing.data.url);
      if (existingUrlKey && existingUrlKey === candidateUrlKey) {
        errors.push({
          code: 'duplicate_url',
          field: 'url',
          conflictPath: existing.path,
          message: `'url' duplicates an existing friend link (${existing.path}).`,
        });
      }
    }

    if (candidateNameKey) {
      const existingNameKey = normalizeNameKey(existing.data.name);
      if (existingNameKey && existingNameKey === candidateNameKey) {
        errors.push({
          code: 'duplicate_name',
          field: 'name',
          conflictPath: existing.path,
          message: `'name' duplicates an existing friend link (${existing.path}).`,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    normalized: {
      name,
      url: parsedUrl?.ok ? parsedUrl.href : rawUrl,
      description,
      avatar: parsedAvatar?.ok ? parsedAvatar.href : rawAvatar,
      backlink: parsedBacklink?.ok ? parsedBacklink.href : rawBacklink,
    },
  };
}

function defaultDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientHttpStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Probes URL reachability with timeout, redirect SSRF guard, one transient retry,
 * and stream cancellation to avoid downloading large bodies.
 */
export async function checkUrlReachability(
  url,
  {
    timeoutMs = FETCH_TIMEOUT_MS,
    rejectHtml = false,
    fetchImpl = globalThis.fetch,
    retries = 1,
    retryDelayMs = 1500,
    delayFn = defaultDelay,
  } = {},
) {
  const parsed = parsePublicHttpUrl(url);
  if (!parsed.ok) {
    return { ok: false, url, error: `Invalid URL (${parsed.reason})` };
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(parsed.href, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'user-agent': BOT_USER_AGENT,
          accept: rejectHtml
            ? 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
            : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        signal: controller.signal,
      });

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const finalUrl = res.url || parsed.href;

      // Release body stream without buffering megabytes of image/page content.
      await res.body?.cancel?.().catch(() => {});

      const finalParsed = parsePublicHttpUrl(finalUrl);
      if (!finalParsed.ok) {
        return {
          ok: false,
          url: parsed.href,
          finalUrl,
          status: res.status,
          contentType,
          error: `Redirect target is not a valid public http(s) URL (${finalParsed.reason})`,
        };
      }

      const statusOk = res.status >= 200 && res.status < 400;
      if (!statusOk) {
        if (attempt < retries && isTransientHttpStatus(res.status)) {
          await delayFn(retryDelayMs);
          continue;
        }
        const wafHint = res.status === 403 ? ' (may be blocked by WAF/bot protection)' : '';
        return {
          ok: false,
          url: parsed.href,
          finalUrl,
          status: res.status,
          contentType,
          error: `HTTP ${res.status}${wafHint}`,
        };
      }
      if (rejectHtml && contentType.includes('text/html')) {
        return {
          ok: false,
          url: parsed.href,
          finalUrl,
          status: res.status,
          contentType,
          error: `Unexpected Content-Type '${contentType}' (expected an image, got HTML)`,
        };
      }

      return { ok: true, url: parsed.href, finalUrl, status: res.status, contentType };
    } catch (err) {
      if (attempt < retries) {
        await delayFn(retryDelayMs);
        continue;
      }
      const reason = err?.name === 'AbortError' ? `Timed out after ${timeoutMs}ms` : err?.message || String(err);
      return { ok: false, url: parsed.href, error: reason };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function extractHtmlTitle(html) {
  if (!isNonEmptyString(html)) return null;
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  return match[1].replace(/\s+/g, ' ').trim().slice(0, 200) || null;
}

function decodeBasicHtmlEntities(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&#x2f;/gi, '/')
    .replace(/&#47;/gi, '/')
    .replace(/&#x3a;/gi, ':')
    .replace(/&#58;/gi, ':');
}

/**
 * Inspects raw HTML for a real `<a ... href="...">` pointing to `siteBase`'s hostname.
 * Strips HTML comments first so commented-out links cannot pass verification.
 */
export function findBacklinkInHtml(html, siteBase = DEFAULT_SITE_URL) {
  if (!isNonEmptyString(html)) return { found: false, matchedUrl: null };
  const targetHost = new URL(siteBase).hostname.toLowerCase();

  // Strip HTML comments before scanning anchor tags.
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const anchorRe = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

  let match;
  while ((match = anchorRe.exec(withoutComments)) !== null) {
    const rawHref = decodeBasicHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
    if (!rawHref || (!rawHref.startsWith('http://') && !rawHref.startsWith('https://') && !rawHref.startsWith('//'))) {
      continue;
    }
    try {
      const candidate = rawHref.startsWith('//') ? `https:${rawHref}` : rawHref;
      const parsed = new URL(candidate);
      if (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        parsed.hostname.toLowerCase() === targetHost
      ) {
        return { found: true, matchedUrl: parsed.toString() };
      }
    } catch {
      // Ignore malformed hrefs.
    }
  }

  return { found: false, matchedUrl: null };
}

async function readTextWithLimit(response, maxBytes = MAX_HTML_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        const remaining = maxBytes - (total - value.byteLength);
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Fetches `backlinkUrl` and verifies that:
 * 1. Any HTTP redirect stays on the same site host (prevents redirect-hijack bypasses to third-party pages).
 * 2. The returned HTML contains a real `<a href>` link to `siteBase`.
 */
export async function checkReciprocalBacklink(
  backlinkUrl,
  {
    siteBase = DEFAULT_SITE_URL,
    timeoutMs = BACKLINK_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    retries = 1,
    retryDelayMs = 1500,
    delayFn = defaultDelay,
  } = {},
) {
  const parsed = parsePublicHttpUrl(backlinkUrl);
  if (!parsed.ok) {
    return { ok: false, url: backlinkUrl, reason: 'invalid_url', error: `Invalid backlink URL (${parsed.reason})` };
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(parsed.href, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'user-agent': BOT_USER_AGENT,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        signal: controller.signal,
      });

      const finalUrl = res.url || parsed.href;
      const contentType = res.headers.get('content-type') || '';

      const finalParsed = parsePublicHttpUrl(finalUrl);
      if (!finalParsed.ok) {
        await res.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          url: parsed.href,
          finalUrl,
          status: res.status,
          contentType,
          reason: 'redirect_invalid',
          error: `Backlink redirected to an invalid or private URL (${finalParsed.reason})`,
        };
      }

      if (!isSameSiteHost(parsed.url.hostname, finalParsed.url.hostname)) {
        await res.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          url: parsed.href,
          finalUrl,
          status: res.status,
          contentType,
          reason: 'redirect_host_mismatch',
          error: `Backlink redirected across domains (${parsed.url.hostname} -> ${finalParsed.url.hostname})`,
        };
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        if (attempt < retries && isTransientHttpStatus(res.status)) {
          await delayFn(retryDelayMs);
          continue;
        }
        const wafHint = res.status === 403 ? ' (may be blocked by WAF/bot protection)' : '';
        return {
          ok: false,
          url: parsed.href,
          finalUrl,
          status: res.status,
          contentType,
          reason: 'http_error',
          error: `HTTP ${res.status}${wafHint}`,
        };
      }

      const html = await readTextWithLimit(res);
      const title = extractHtmlTitle(html);
      const hit = findBacklinkInHtml(html, siteBase);

      if (!hit.found) {
        return {
          ok: false,
          url: parsed.href,
          finalUrl,
          status: res.status,
          contentType,
          title,
          reason: 'link_not_found',
          error: `No <a href> link pointing to ${siteBase} found on page`,
        };
      }

      return {
        ok: true,
        url: parsed.href,
        finalUrl,
        status: res.status,
        contentType,
        title,
        matchedUrl: hit.matchedUrl,
      };
    } catch (err) {
      if (attempt < retries) {
        await delayFn(retryDelayMs);
        continue;
      }
      const reason = err?.name === 'AbortError' ? `Timed out after ${timeoutMs}ms` : err?.message || String(err);
      return {
        ok: false,
        url: parsed.href,
        reason: 'fetch_error',
        error: reason,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Runs the complete end-to-end validation suite (schema + uniqueness + reachability + reciprocal backlink)
 * for a single friend link entry.
 */
export async function validateFriendEntry(entry, {
  siteBase = DEFAULT_SITE_URL,
  existingEntries = [],
  currentPath = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const schema = validateFriendSchema(entry, {
    siteBase,
    existingEntries,
    requireBacklink: true,
    currentPath,
  });

  const normalized = schema.normalized;
  const hasUrlError = schema.errors.some((e) => e.field === 'url' && ['invalid_url', 'self_url'].includes(e.code));
  const hasAvatarError = schema.errors.some((e) => e.field === 'avatar' && e.code === 'invalid_avatar');
  const hasBacklinkSchemaError = schema.errors.some(
    (e) =>
      e.field === 'backlink' &&
      ['missing_backlink', 'invalid_backlink', 'self_backlink', 'backlink_host_mismatch'].includes(e.code),
  );

  // Run network checks in parallel for every syntactically valid URL so the user gets full feedback in one pass.
  const [siteCheck, avatarCheck, backlinkCheck] = await Promise.all([
    normalized?.url && !hasUrlError
      ? checkUrlReachability(normalized.url, { rejectHtml: false, fetchImpl })
      : Promise.resolve({
          ok: false,
          skipped: true,
          url: normalized?.url || '',
          error: hasUrlError ? 'Skipped due to invalid site URL' : 'Missing site URL',
        }),
    normalized?.avatar && !hasAvatarError
      ? checkUrlReachability(normalized.avatar, { rejectHtml: true, fetchImpl })
      : Promise.resolve({
          ok: false,
          skipped: true,
          url: normalized?.avatar || '',
          error: hasAvatarError ? 'Skipped due to invalid avatar URL' : 'Missing avatar URL',
        }),
    normalized?.backlink && !hasBacklinkSchemaError
      ? checkReciprocalBacklink(normalized.backlink, { siteBase, fetchImpl })
      : Promise.resolve({
          ok: false,
          skipped: true,
          url: normalized?.backlink || '',
          reason: 'schema_error',
          error: hasBacklinkSchemaError ? 'Skipped due to backlink schema/host error' : 'Missing backlink URL',
        }),
  ]);

  const passed = schema.ok && siteCheck.ok && avatarCheck.ok && backlinkCheck.ok;

  return {
    passed,
    schema,
    siteCheck,
    avatarCheck,
    backlinkCheck,
    normalized,
  };
}
