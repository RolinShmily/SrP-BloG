import fs from 'node:fs';
import path from 'node:path';

export const FRIENDS_DIR = 'content/friends/';
export const FRIENDS_DIR_NAME = 'content/friends';
export const SITE_CONFIG_FILE = 'src/config/site.ts';
export const DEFAULT_SITE_URL = 'https://blog.srprolin.com';
export const DEPLOY_WORKFLOW_FILE = 'deploy.yml';

export const REQUIRED_FIELDS = Object.freeze(['name', 'url', 'description', 'avatar']);
export const ALLOWED_FIELDS = new Set(['name', 'url', 'description', 'avatar', 'backlink']);
export const FORBIDDEN_FIELDS = Object.freeze(['vip']);

export const MAX_NAME_LENGTH = 80;
export const MAX_DESCRIPTION_LENGTH = 300;
export const MAX_FILENAME_LENGTH = 50;
export const MAX_HTML_BYTES = 5 * 1024 * 1024; // 5 MiB guard against oversized pages

export const FETCH_TIMEOUT_MS = 10_000;
export const BACKLINK_TIMEOUT_MS = 15_000;

export const BOT_USER_AGENT =
  'Mozilla/5.0 (compatible; SrP-BloG-FriendBot/2.0; +https://blog.srprolin.com/friends/)';

export const LABELS = Object.freeze({
  FRIEND: 'friend-link',
  AVATAR_OK: 'avatar:reachable',
  AVATAR_BAD: 'avatar:unreachable',
  SITE_OK: 'site:reachable',
  SITE_BAD: 'site:unreachable',
  ALL_OK: 'urls:reachable',
  BACKLINK_PENDING: 'backlink:pending',
  BACKLINK_VERIFIED: 'backlink:verified',
});

export const LABEL_COLORS = Object.freeze({
  [LABELS.FRIEND]: '0075ca',
  [LABELS.AVATAR_OK]: '0e8a16',
  [LABELS.AVATAR_BAD]: 'd93f0b',
  [LABELS.SITE_OK]: '0e8a16',
  [LABELS.SITE_BAD]: 'd93f0b',
  [LABELS.ALL_OK]: '0e8a16',
  [LABELS.BACKLINK_PENDING]: 'fbca04',
  [LABELS.BACKLINK_VERIFIED]: '0e8a16',
});

export const STATUS_LABELS = Object.freeze([
  LABELS.AVATAR_OK,
  LABELS.AVATAR_BAD,
  LABELS.SITE_OK,
  LABELS.SITE_BAD,
  LABELS.ALL_OK,
  LABELS.BACKLINK_PENDING,
  LABELS.BACKLINK_VERIFIED,
]);

export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

export const RECHECK_COMMAND_RE = /^\/recheck(?:\s|$)/i;
export const FINGERPRINT_MARKER_PREFIX = '<!-- friend-link-bot:fingerprint=';

/**
 * Extracts canonical site URL from `src/config/site.ts` source text.
 * Matches the top-level `url:` property inside `export const siteConfig = { ... }`.
 */
export function extractSiteUrlFromSource(source) {
  if (typeof source !== 'string' || !source.trim()) return DEFAULT_SITE_URL;
  const configStart = source.indexOf('export const siteConfig');
  const slice = configStart >= 0 ? source.slice(configStart) : source;
  const match = slice.match(/^\s{2}url:\s*["'](https?:\/\/[^"']+)["']/m);
  if (match) return match[1].replace(/\/+$/, '');
  const fallback = slice.match(/[^\w]url\s*:\s*["'](https?:\/\/[^"']+)["']/);
  return fallback ? fallback[1].replace(/\/+$/, '') : DEFAULT_SITE_URL;
}

/**
 * Reads the canonical site URL from local `src/config/site.ts`, falling back to DEFAULT_SITE_URL.
 */
export function readLocalSiteUrl(repoRoot = process.cwd()) {
  const filePath = path.join(repoRoot, SITE_CONFIG_FILE);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return extractSiteUrlFromSource(raw);
  } catch {
    return DEFAULT_SITE_URL;
  }
}
