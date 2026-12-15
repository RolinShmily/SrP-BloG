import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getAllPosts,
  getAllTags,
  getPostBySlug,
  getSiteStats,
} from "../src/lib/content";
import { collectDictionaryKeys, dictionaries, getDictionary } from "../src/i18n";
import { getFriendLinks } from "../src/lib/friends";
import { getSponsors } from "../src/lib/sponsors";
import { siteConfig } from "../src/config/site";
import { articleJsonLd, pageMeta, postMeta } from "../src/router/seo";
import { CUSTOM_FONT_SIZE_TOKENS } from "../src/lib/utils";
import { postsDir, publicPostsDir, syncPostAssets } from "./sync-post-assets";
import { LocalContentProvider } from "../src/lib/content/provider";
import { comparePostsByPublishedDate, sortPostsByPublishedDate } from "../src/lib/content/sort";

/** Reads one meta descriptor's `content` by its `name` or `property` key. */
function metaContent(
  descriptors: readonly object[],
  field: "name" | "property",
  value: string
): unknown {
  for (const descriptor of descriptors) {
    const record = descriptor as Record<string, unknown>;
    if (record[field] === value) return record.content;
  }
  return undefined;
}

/** Returns true when the value parses as an absolute http(s) URL. */
function isHttpUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

interface FlatPostFile {
  slug: string;
  fileName: string;
}

/** Lists every co-located post file: `content/posts/<slug>/index.md`. */
function listPostFiles(): FlatPostFile[] {
  const files: FlatPostFile[] = [];
  if (!fs.existsSync(postsDir)) return files;

  for (const slugEntry of fs.readdirSync(postsDir, { withFileTypes: true })) {
    if (!slugEntry.isDirectory()) continue;
    const slugDir = path.join(postsDir, slugEntry.name);
    for (const fileEntry of fs.readdirSync(slugDir, { withFileTypes: true })) {
      const match = /^index\.mdx?$/.exec(fileEntry.name);
      if (match && fileEntry.isFile()) {
        files.push({ slug: slugEntry.name, fileName: fileEntry.name });
      }
    }
  }
  return files;
}

async function verifyContent() {
  console.log("==================================================");
  console.log("  Running Content Pipeline Verification Suite");
  console.log("==================================================\n");

  let passedTests = 0;
  let failedTests = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✓ ${message}`);
      passedTests++;
    } else {
      console.error(`  ✗ FAIL: ${message}`);
      failedTests++;
    }
  }

  // 1. Verify co-located directory layout
  console.log("1. Verifying co-located layout under content/posts/...");
  assert(fs.existsSync(postsDir), `Root directory content/posts exists`);
  assert(
    fs.existsSync(path.join(process.cwd(), "content/friends")),
    `Friend links directory content/friends/ exists`
  );

  const postDirs = fs
    .readdirSync(postsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory());
  const flatMarkdownFiles = fs
    .readdirSync(postsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.mdx?$/.test(entry.name));
  const postFiles = listPostFiles();

  assert(
    postDirs.length > 0,
    `content/posts contains post directories (got: ${postDirs.length})`
  );
  assert(
    postFiles.length === postDirs.length,
    `Every post directory has an index.md (${postFiles.length}/${postDirs.length})`
  );
  assert(
    flatMarkdownFiles.length === 0,
    `No legacy flat markdown files remain in content/posts root (got: ${flatMarkdownFiles.length})`
  );
  const dirsMissingIndex = postDirs.filter(
    (entry) => !fs.existsSync(path.join(postsDir, entry.name, "index.md"))
  );
  assert(
    dirsMissingIndex.length === 0,
    `Every post directory has an index.md (missing: ${dirsMissingIndex.map((d) => d.name).join(", ") || "none"})`
  );
  // Every post now co-locates its images, so the fixture is a published post that
  // carries a post-local image in frontmatter as well as in its body.
  const COVER_POST = "6-srp-cfg-1";
  const COVER_FILE = "CS2_PRO_signature.jpg";
  const coverAsset = path.join(postsDir, COVER_POST, COVER_FILE);
  assert(
    fs.existsSync(coverAsset),
    `Co-located asset preserved in post directory (content/posts/${COVER_POST}/${COVER_FILE})`
  );
  assert(
    !fs.existsSync(path.join(process.cwd(), "public/assets/images")),
    `Legacy shared image directory public/assets/images has been migrated away`
  );

  // 2. Verify Post Count & Frontmatter Parsing
  console.log("\n2. Verifying Posts Count and Frontmatter Parsing...");
  const allPosts = await getAllPosts({ includeDrafts: true });
  assert(
    allPosts.length === postDirs.length,
    `Total posts parsed equals directory count (got: ${allPosts.length})`
  );

  const publishedPosts = await getAllPosts({ includeDrafts: false });
  const expectedPublishedCount = allPosts.filter((p) => !p.draft).length;
  assert(
    publishedPosts.length === expectedPublishedCount,
    `Published posts count equals non-draft posts (got: ${publishedPosts.length})`
  );

  const slugs = new Set<string>();
  let allHaveValidFields = true;
  let allImagesResolved = true;

  for (const post of allPosts) {
    if (slugs.has(post.slug)) {
      console.error(`    Duplicate slug found: ${post.slug}`);
      allHaveValidFields = false;
    }
    slugs.add(post.slug);

    if (!post.title || !post.published || !post.updated || post.wordCount <= 0 || !post.readingTime) {
      console.error(`    Invalid post metadata in slug: ${post.slug}`);
      allHaveValidFields = false;
    }

    if (post.image && post.image.startsWith("../assets")) {
      console.error(
        `    Unresolved relative image path in frontmatter: ${post.image} in ${post.slug}`
      );
      allImagesResolved = false;
    }
  }

  assert(slugs.size === allPosts.length, `All ${allPosts.length} posts have unique canonical slugs`);
  assert(
    allHaveValidFields,
    `All posts have valid title, published date, updated date, wordCount, and readingTime`
  );

  const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;
  let allDatesValid = true;
  for (const post of allPosts) {
    if (!isoDateRegex.test(post.published)) {
      console.error(`    Invalid published date format: ${post.published} in ${post.slug}`);
      allDatesValid = false;
    }
    if (!post.updated || !isoDateRegex.test(post.updated)) {
      console.error(`    Invalid updated date format: ${post.updated} in ${post.slug}`);
      allDatesValid = false;
    } else if (post.updated < post.published) {
      console.error(
        `    Updated date (${post.updated}) is before published date (${post.published}) in ${post.slug}`
      );
      allDatesValid = false;
    }
  }
  assert(allDatesValid, `All posts have valid ISO published and updated dates with updated >= published`);
  assert(allImagesResolved, `All frontmatter image paths resolved to browser-ready paths`);
  assert(
    allPosts.every((post) => post.excerpt && post.excerpt.length > 0),
    `Every post has a non-empty excerpt`
  );
  const missingDescriptions = publishedPosts
    .filter((post) => !post.description?.trim())
    .map((post) => post.slug);
  if (missingDescriptions.length > 0) {
    console.error(`    Missing description in published post(s): ${missingDescriptions.join(", ")}`);
  }
  const normalizedTitles = publishedPosts.map((post) => post.title.trim().toLocaleLowerCase());
  const normalizedDescriptions = publishedPosts.map((post) =>
    (post.description || post.excerpt || "").trim().toLocaleLowerCase()
  );
  assert(
    missingDescriptions.length === 0,
    `Every published post has an explicit, non-empty search description${
      missingDescriptions.length > 0 ? ` (missing: ${missingDescriptions.join(", ")})` : ""
    }`
  );
  assert(
    new Set(normalizedTitles).size === publishedPosts.length,
    `Published post titles are unique (${publishedPosts.length} checked)`
  );
  assert(
    new Set(normalizedDescriptions).size === publishedPosts.length,
    `Published post descriptions are unique (${publishedPosts.length} checked)`
  );

  // 3. Verify Sorting Order
  console.log("\n3. Verifying Post Sorting Order (pinned first, then date descending)...");
  const publishedPinned = publishedPosts.filter((post) => post.pinned);
  const publishedUnpinned = publishedPosts.filter((post) => !post.pinned);
  assert(
    publishedPosts.every((post, index) =>
      index < publishedPinned.length ? post.pinned : !post.pinned
    ),
    `Pinned published posts precede unpinned posts (${publishedPinned.length} pinned)`
  );
  for (const [group, label] of [[publishedPinned, "Pinned"], [publishedUnpinned, "Unpinned"]] as const) {
    assert(
      group.every((post, index) =>
        index === 0 || comparePostsByPublishedDate(group[index - 1], post) <= 0
      ),
      `${label} published posts are sorted newest first (${group.length} posts)`
    );
  }

  // Exercise zero, multiple and draft-only pins independently of the current content.
  const sortProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), "srp-post-sort-"));
  const writeProbe = (slug: string, published: string, pinned: boolean, draft = false) => {
    const dir = path.join(sortProbeDir, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "index.md"),
      `---\ntitle: ${slug}\npublished: ${published}\npinned: ${pinned}\ndraft: ${draft}\n---\nProbe post.\n`
    );
  };
  try {
    writeProbe("older-pinned", "2026-01-01", true);
    writeProbe("newer-pinned", "2026-03-01", true);
    writeProbe("newest-unpinned", "2026-04-01", false);
    writeProbe("draft-pinned", "2026-05-01", true, true);
    const probe = new LocalContentProvider(sortProbeDir);
    const multiplePins = await probe.getAllPosts();
    assert(
      multiplePins.map((post) => post.slug).join(",") === "newer-pinned,older-pinned,newest-unpinned",
      "Multiple pinned posts sort by date, ahead of unpinned posts; pinned drafts stay hidden"
    );
    assert(
      sortPostsByPublishedDate(multiplePins).map((post) => post.slug).join(",") ===
        "newest-unpinned,newer-pinned,older-pinned",
      "Chronological archive order ignores pinned status"
    );
    writeProbe("older-pinned", "2026-01-01", false);
    writeProbe("newer-pinned", "2026-03-01", false);
    probe.invalidateCache();
    assert(
      (await probe.getAllPosts()).map((post) => post.slug).join(",") ===
        "newest-unpinned,newer-pinned,older-pinned",
      "Zero published pins are allowed even when a draft remains pinned"
    );
  } finally {
    fs.rmSync(sortProbeDir, { recursive: true, force: true });
  }

  // 4. Verify HTML Rendering, Math, Code Highlighting, and TOC on all posts
  console.log(`\n4. Verifying Markdown Rendering across all ${allPosts.length} posts...`);
  let renderErrors = 0;
  let hasImageUnresolvedInBody = false;
  let bodyHeadingLevelErrors = 0;
  let bodyImageAltErrors = 0;

  for (const post of allPosts) {
    try {
      const detail = await getPostBySlug(post.slug, { includeDrafts: true });
      if (!detail) {
        console.error(`    Failed to fetch detail for slug: ${post.slug}`);
        renderErrors++;
        continue;
      }
      if (detail.contentHtml.includes('src="../assets/images/')) {
        console.error(`    Unresolved ../assets/images in body of ${post.slug}`);
        hasImageUnresolvedInBody = true;
      }
      if (/<h1(?:\s|>)/i.test(detail.contentHtml)) {
        console.error(`    Markdown body contains an H1 in ${post.slug}`);
        bodyHeadingLevelErrors++;
      }
      const bodyImages = detail.contentHtml.match(/<img\b[^>]*>/gi) || [];
      const imagesWithoutAlt = bodyImages.filter((image) => {
        const alt = image.match(/\balt="([^"]*)"/i)?.[1];
        return !alt?.trim();
      });
      if (imagesWithoutAlt.length > 0) {
        console.error(`    ${imagesWithoutAlt.length} body image(s) lack descriptive alt text in ${post.slug}`);
        bodyImageAltErrors += imagesWithoutAlt.length;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`    Error rendering ${post.slug}: ${message}`);
      renderErrors++;
    }
  }
  assert(
    renderErrors === 0,
    `All ${allPosts.length} posts rendered without throwing errors (errors: ${renderErrors})`
  );
  assert(!hasImageUnresolvedInBody, `No unresolved ../assets/images/ found in rendered HTML`);
  assert(
    bodyHeadingLevelErrors === 0,
    `Markdown body headings are nested below the page title (H1 occurrences: ${bodyHeadingLevelErrors})`
  );
  assert(
    bodyImageAltErrors === 0,
    `Content images have descriptive alt text (missing/empty alt: ${bodyImageAltErrors})`
  );

  // Math Rendering Verification
  const MATH_POST = "9-markdown-1";
  const mathPost = await getPostBySlug(MATH_POST, { includeDrafts: true });
  const hasKatex = mathPost?.contentHtml.includes('class="katex"');
  assert(Boolean(hasKatex), `KaTeX formulas rendered correctly in ${MATH_POST} (contains class="katex")`);

  // Code Highlighting and Line Numbers Verification
  const CODE_POST = "45-immortalwrt-1";
  const codePost = await getPostBySlug(CODE_POST);
  const hasCodeBlock = codePost?.contentHtml.includes("data-rehype-pretty-code-figure");
  const hasLineNumbers = codePost?.contentHtml.includes("data-line-numbers");
  assert(Boolean(hasCodeBlock), `Shiki code blocks highlighted with data-rehype-pretty-code-figure`);
  assert(Boolean(hasLineNumbers), `Code blocks include line numbers (data-line-numbers attribute)`);
  assert(
    Boolean(codePost?.toc && codePost.toc.length > 0),
    `Headings extracted for Table of Contents (${codePost?.toc.length} headings in ${CODE_POST})`
  );

  // 5. Verify slug lookup and draft isolation
  console.log("\n5. Verifying slug lookup and draft isolation...");
  const testSlug = "51-git-ssh-1";
  const postRaw = await getPostBySlug(testSlug);
  const postEncoded = await getPostBySlug(encodeURIComponent(testSlug));
  assert(Boolean(postRaw), `Slug resolves by raw directory name (${testSlug})`);
  assert(
    Boolean(postEncoded) && postEncoded?.slug === testSlug,
    `Slug resolves when percent-encoded (${encodeURIComponent(testSlug)})`
  );
  assert(
    postRaw?.slug === testSlug,
    `Slug is preserved verbatim as the canonical slug (got: ${postRaw?.slug})`
  );

  const nonExistentPost = await getPostBySlug("non-existent-post-slug");
  assert(nonExistentPost === null, `Non-existent posts return null (non-existent-post-slug -> null)`);

  // 6. Verify asset references and the prebuild sync script
  console.log("\n6. Verifying post-local assets and scripts/sync-post-assets.ts...");
  const dockerMc = await getPostBySlug("30-docker-mc-1", "zh");
  assert(
    Boolean(dockerMc?.image?.startsWith("/posts/30-docker-mc-1/")),
    `Post-local frontmatter image resolves under /posts/<slug>/ (${dockerMc?.image})`
  );
  assert(
    Boolean(dockerMc?.contentHtml.includes('src="/posts/30-docker-mc-1/')),
    `Body images rewritten to /posts/<slug>/ in rendered HTML`
  );
  // The old shared-assets form must no longer appear anywhere in rendered HTML.
  assert(
    !dockerMc?.contentHtml.includes("/assets/images/"),
    `Rendered HTML no longer references the retired /assets/images/ path`
  );
  const coverPost = await getPostBySlug(COVER_POST, "zh", { includeDrafts: true });
  assert(
    coverPost?.image === `/posts/${COVER_POST}/${COVER_FILE}`,
    `Post-local ./${COVER_FILE} resolves to /posts/${COVER_POST}/${COVER_FILE} (got: ${coverPost?.image})`
  );

  const syncProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), "srp-post-assets-"));
  try {
    const firstSync = await syncPostAssets({ destination: syncProbeDir });
    const secondSync = await syncPostAssets({ destination: syncProbeDir });
    const syncedCoverProbe = path.join(syncProbeDir, COVER_POST, COVER_FILE);
    assert(
      firstSync.copied.includes(path.join(COVER_POST, COVER_FILE)),
      `sync-post-assets copies ${COVER_POST}/${COVER_FILE} into a fresh destination`
    );
    assert(
      secondSync.copied.length === 0 && secondSync.skipped.length === firstSync.copied.length,
      `sync-post-assets is idempotent (second run copied ${secondSync.copied.length}, skipped ${secondSync.skipped.length})`
    );
    assert(
      fs.existsSync(syncedCoverProbe) &&
        fs.statSync(syncedCoverProbe).size === fs.statSync(coverAsset).size,
      `Copied asset byte size matches its source (${fs.existsSync(syncedCoverProbe) ? fs.statSync(syncedCoverProbe).size : "missing"} bytes)`
    );

    // A directory left in the destination by a renamed or deleted post must not
    // survive the next sync, or it ships to production as an orphan.
    const orphanDir = path.join(syncProbeDir, "a-post-that-no-longer-exists");
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, "stale.png"), "stale");
    const prunedSync = await syncPostAssets({ destination: syncProbeDir });
    assert(
      prunedSync.pruned.includes("a-post-that-no-longer-exists") &&
        !fs.existsSync(orphanDir),
      `sync-post-assets prunes destination directories with no source counterpart`
    );
    assert(
      fs.existsSync(syncedCoverProbe),
      `Pruning leaves directories that still have a source untouched`
    );
  } finally {
    fs.rmSync(syncProbeDir, { recursive: true, force: true });
  }

  await syncPostAssets();
  const syncedCover = path.join(publicPostsDir, COVER_POST, COVER_FILE);
  assert(fs.existsSync(syncedCover), `public/posts/${COVER_POST}/${COVER_FILE} exists after sync`);

  // The thumbnail contract has to hold on both sides of `siteConfig.cardThumbnail`:
  // a card may only advertise a `.thumb.webp` the build actually emits, and with
  // the toggle off it must fall back to the original cover instead of 404ing.
  const coverThumbName = `${path.parse(COVER_FILE).name}.thumb.webp`;
  const coverThumbPath = path.join(publicPostsDir, COVER_POST, coverThumbName);
  if (siteConfig.cardThumbnail === false) {
    assert(
      !coverPost?.thumbnail && !fs.existsSync(coverThumbPath),
      `cardThumbnail disabled -> no thumbnail emitted, cards use the original cover`
    );
  } else {
    assert(
      coverPost?.thumbnail === `/posts/${COVER_POST}/${coverThumbName}` &&
        fs.existsSync(coverThumbPath),
      `cardThumbnail enabled -> cards point at an emitted thumbnail (${coverPost?.thumbnail})`
    );
  }

  // 7. Verify Tags Aggregation
  console.log("\n7. Verifying Tags Aggregation...");
  const tags = await getAllTags();
  assert(tags.length > 0, `Tags aggregated successfully (total tags: ${tags.length})`);
  const isTagsSorted = tags.every((tag, idx) => idx === 0 || tags[idx - 1].count >= tag.count);
  assert(isTagsSorted, `Tags are sorted descending by post count`);

  // 8. Verify Site Stats & Search Index
  console.log("\n8. Verifying Site Stats and Search Index...");
  const stats = await getSiteStats();
  const manualWordCount = publishedPosts.reduce((sum, post) => sum + post.wordCount, 0);
  assert(
    stats.totalPosts === publishedPosts.length,
    `SiteStats.totalPosts matches published posts count (${publishedPosts.length})`
  );
  assert(
    stats.totalWordCount === manualWordCount,
    `SiteStats.totalWordCount (${stats.totalWordCount}) equals sum of published word counts (${manualWordCount})`
  );

  assert(
    publishedPosts.every(
      (item) => Boolean(item.slug && item.title && item.published)
    ),
    `Every published post includes valid slug/title/published date for search indexing`
  );

  // 9. Verify i18n dictionaries
  console.log("\n9. Verifying UI i18n dictionaries (zh/en key parity)...");
  const zhKeys = collectDictionaryKeys(dictionaries.zh).sort();
  const enKeys = collectDictionaryKeys(dictionaries.en).sort();
  const missingInEn = zhKeys.filter((key) => !enKeys.includes(key));
  const missingInZh = enKeys.filter((key) => !zhKeys.includes(key));
  assert(
    missingInEn.length === 0 && missingInZh.length === 0,
    `zh/en dictionaries expose identical keys (${zhKeys.length} keys; en missing: ${missingInEn.join(", ") || "none"}; zh missing: ${missingInZh.join(", ") || "none"})`
  );

  const requiredKeys = [
    "stats.totalPosts",
    "stats.totalWords",
    "stats.minutesRead",
    "stats.words",
    "stats.views",
    "stats.visitors",
    "search.placeholder",
    "pagination.prev",
    "pagination.next",
    "post.prev",
    "post.next",
    "friends.apply",
    "archives.timeline",
    "archives.year",
  ];
  const missingRequired = requiredKeys.filter((key) => !zhKeys.includes(key));
  assert(
    missingRequired.length === 0,
    `Dictionary covers the required UI strings (missing: ${missingRequired.join(", ") || "none"})`
  );

  const allStringValues = [...zhKeys, ...enKeys].length > 0;
  assert(
    allStringValues &&
      getDictionary("zh").stats.totalPosts === "文章总数" &&
      getDictionary("en").stats.totalPosts === "Total Posts",
    `getDictionary() returns locale-specific strings`
  );

  // 10. Verify Friend Links Provider
  //
  // Naming convention (intentional, see README "File naming convention"):
  // the file name is the entry's STABLE IDENTIFIER, while the displayed name
  // comes from the `name` field. The two are allowed to differ — some files
  // keep their original names from the upstream repository (e.g.
  // `雨月空间.json` has `"name": "Mintimate's Blog"`). Do NOT add an assertion
  // that the file name must match `name`, and do not "fix" such mismatches:
  // renaming breaks historical PRs, external references and diff traceability.
  console.log("\n10. Verifying Friend Links Provider from content/friends/...");
  const friendsDir = path.join(process.cwd(), "content/friends");
  const friendFiles = fs.existsSync(friendsDir)
    ? fs
        .readdirSync(friendsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json"))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b))
    : [];
  assert(fs.existsSync(friendsDir), `Friend links directory content/friends/ exists`);
  assert(
    friendFiles.length > 0,
    `content/friends/ contains JSON files (got: ${friendFiles.length})`
  );

  const friendFileErrors: string[] = [];
  const friendUrlErrors: string[] = [];
  const friendAvatarErrors: string[] = [];
  const duplicateUrls: string[] = [];
  const duplicateNames: string[] = [];
  const seenFriendUrls = new Map<string, string>();
  const seenFriendNames = new Map<string, string>();

  for (const fileName of friendFiles) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(friendsDir, fileName), "utf8"));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      friendFileErrors.push(`${fileName}: invalid JSON (${reason})`);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      friendFileErrors.push(`${fileName}: must contain a single JSON object`);
      continue;
    }

    const entry = parsed as Record<string, unknown>;
    const name = String(entry.name ?? "").trim();
    const url = String(entry.url ?? "").trim();
    const description = String(entry.description ?? "").trim();
    const avatar = String(entry.avatar ?? entry.avartar ?? "").trim();

    for (const [field, value] of [
      ["name", name],
      ["url", url],
      ["description", description],
      ["avatar", avatar],
    ] as const) {
      if (!value) friendFileErrors.push(`${fileName}: missing required field ${field}`);
    }

    if (url && !isHttpUrl(url)) friendUrlErrors.push(`${fileName}: url is not http(s) (${url})`);
    if (avatar && !isHttpUrl(avatar)) {
      friendAvatarErrors.push(`${fileName}: avatar is not http(s) (${avatar})`);
    }

    if (url) {
      const key = url.replace(/\/+$/, "").toLowerCase();
      const owner = seenFriendUrls.get(key);
      if (owner) duplicateUrls.push(`${fileName} <-> ${owner} (${url})`);
      else seenFriendUrls.set(key, fileName);
    }
    if (name) {
      const owner = seenFriendNames.get(name);
      if (owner) duplicateNames.push(`${fileName} <-> ${owner} (${name})`);
      else seenFriendNames.set(name, fileName);
    }
  }

  assert(
    friendFileErrors.length === 0,
    `Every content/friends/*.json is a single object with name/url/description/avatar (${friendFileErrors.join("; ") || "all valid"})`
  );
  assert(
    friendUrlErrors.length === 0,
    `Every friend link url is a valid http(s) URL (${friendUrlErrors.join("; ") || "all valid"})`
  );
  assert(
    friendAvatarErrors.length === 0,
    `Every friend link avatar is a valid http(s) URL (${friendAvatarErrors.join("; ") || "all valid"})`
  );
  assert(
    duplicateUrls.length === 0,
    `Friend link urls are unique across content/friends/ (${duplicateUrls.join("; ") || "no duplicates"})`
  );
  assert(
    duplicateNames.length === 0,
    `Friend link names are unique across content/friends/ (${duplicateNames.join("; ") || "no duplicates"})`
  );

  const friendLinks = await getFriendLinks();
  assert(
    friendLinks.length === friendFiles.length,
    `Friend links parsed all ${friendFiles.length} entries from content/friends/ (got: ${friendLinks.length})`
  );
  assert(
    friendLinks.every((link) => Boolean(link.name && link.url && link.description && link.avatar)),
    `Every friend link has valid name, url, description, and avatar`
  );

  console.log("\n11. Verifying Sponsors Provider from content/sponsors/...");
  const sponsorsDir = path.join(process.cwd(), "content/sponsors");
  assert(fs.existsSync(sponsorsDir), `Sponsors directory content/sponsors/ exists`);

  const sponsors = await getSponsors();
  assert(
    sponsors.length > 0,
    `At least one sponsor parsed from content/sponsors/ (got: ${sponsors.length})`
  );
  assert(
    sponsors.every((sponsor) => Boolean(sponsor.name && sponsor.date)),
    `Every sponsor has a name and a date`
  );
  assert(
    sponsors.every((sponsor) => sponsor.currency === "CNY" || sponsor.currency === "USD"),
    `Every sponsor has a valid currency (CNY or USD) (got: ${sponsors.map((s) => s.currency).join(", ")})`
  );
  assert(
    sponsors.every((sponsor) => /^\d{4}-\d{2}-\d{2}$/.test(sponsor.date)),
    `Every sponsor date is ISO YYYY-MM-DD (got: ${sponsors.map((s) => s.date).join(", ")})`
  );

  const sponsorAvatarErrors = sponsors
    .filter((sponsor) => sponsor.avatar && !isHttpUrl(sponsor.avatar))
    .map((sponsor) => `${sponsor.name}: avatar is not http(s) (${sponsor.avatar})`);
  assert(
    sponsorAvatarErrors.length === 0,
    `Every sponsor avatar is a valid http(s) URL (${sponsorAvatarErrors.join("; ") || "all valid"})`
  );

  const duplicateSponsorNames = sponsors
    .map((sponsor) => sponsor.name)
    .filter((name, index, all) => all.indexOf(name) !== index);
  assert(
    duplicateSponsorNames.length === 0,
    `Sponsor names are unique across content/sponsors/ (${[...new Set(duplicateSponsorNames)].join("; ") || "no duplicates"})`
  );

  // The sponsorship section renders real payment codes; a missing file would
  // silently degrade to a broken image in production, so check the assets.
  const sponsorQrAssets = [
    "public/sponsors/alipay.png",
    "public/sponsors/wechat.png",
    "public/sponsors/afdian-button-zh.svg",
    "public/sponsors/afdian-button-en.svg",
  ];
  const missingQrAssets = sponsorQrAssets.filter(
    (asset) => !fs.existsSync(path.join(process.cwd(), asset))
  );
  assert(
    missingQrAssets.length === 0,
    `Sponsorship QR assets exist (${missingQrAssets.join(", ") || "all present"})`
  );

  // A custom `text-<name>` font-size token is indistinguishable from a text
  // colour to tailwind-merge unless it is registered in src/lib/utils.ts. When
  // it is not, `cn()` silently drops the accompanying colour class — the
  // pagination button once rendered white-on-white in dark mode this way.
  console.log("\n12. Verifying tailwind-merge font-size token registration...");
  const tailwindConfigSrc = fs.readFileSync(
    path.join(process.cwd(), "tailwind.config.ts"),
    "utf8"
  );
  const fontSizeBlock = tailwindConfigSrc.match(/fontSize:\s*\{([\s\S]*?)\n\s{6}\}/);
  assert(
    Boolean(fontSizeBlock),
    `tailwind.config.ts declares a theme.fontSize block`
  );
  const configuredFontSizes = fontSizeBlock
    ? [...fontSizeBlock[1].matchAll(/^\s*"?([\w-]+)"?:/gm)].map((m) => m[1])
    : [];
  const unregisteredFontSizes = configuredFontSizes.filter(
    (token) => !(CUSTOM_FONT_SIZE_TOKENS as readonly string[]).includes(token)
  );
  assert(
    unregisteredFontSizes.length === 0,
    `Every theme.fontSize token is registered in CUSTOM_FONT_SIZE_TOKENS (${unregisteredFontSizes.join(", ") || "all registered"})`
  );

  console.log("\n13. Verifying Open Graph and Social Metadata Support...");
  const ogImagePath = path.join(process.cwd(), "public", "og", "og.png");
  assert(fs.existsSync(ogImagePath), "Default Open Graph image public/og/og.png exists");
  const ogImageStat = fs.statSync(ogImagePath);
  assert(
    ogImageStat.size > 10240,
    `public/og/og.png is non-empty (>10KB, got: ${ogImageStat.size} bytes)`
  );

  const ogImageHeader = fs.readFileSync(ogImagePath);
  const isPng =
    ogImageHeader.length > 8 &&
    ogImageHeader[0] === 0x89 &&
    ogImageHeader[1] === 0x50 &&
    ogImageHeader[2] === 0x4e &&
    ogImageHeader[3] === 0x47;
  assert(isPng, "public/og/og.png has a valid PNG signature");

  assert(
    typeof siteConfig.ogImage === "string" && siteConfig.ogImage.startsWith("/"),
    `siteConfig.ogImage is configured as absolute path (${siteConfig.ogImage})`
  );

  const pageDescriptors = pageMeta({
    title: "测试页面",
    description: "测试描述",
    path: "/test/",
  });
  assert(
    metaContent(pageDescriptors, "property", "og:type") === "website" &&
      metaContent(pageDescriptors, "property", "og:site_name") === siteConfig.title &&
      metaContent(pageDescriptors, "property", "og:url") === `${siteConfig.url}/test/`,
    "pageMeta produces valid website Open Graph metadata"
  );
  assert(
    metaContent(pageDescriptors, "name", "twitter:card") === "summary_large_image",
    "pageMeta produces summary_large_image Twitter card"
  );

  const postWithCover = allPosts.find((p) => Boolean(p.image));
  assert(Boolean(postWithCover), "At least one post with a cover image exists");
  if (postWithCover) {
    const articleData = articleJsonLd(postWithCover);
    assert(
      articleData["@type"] === "BlogPosting" &&
        articleData.headline === postWithCover.title &&
        articleData.datePublished === postWithCover.published &&
        Array.isArray(articleData.image) &&
        articleData.image[0] === new URL(postWithCover.image!, siteConfig.url).toString(),
      "articleJsonLd emits article identity, dates, and an absolute cover URL"
    );
    const postDescriptors = postMeta(postWithCover);
    const coverUrl = new URL(postWithCover.image!, siteConfig.url).toString();
    assert(
      metaContent(postDescriptors, "property", "og:type") === "article" &&
        metaContent(postDescriptors, "property", "og:image") === coverUrl,
      "postMeta uses post.image when cover exists"
    );
  }

  const postWithoutCover = allPosts.find((p) => !p.image) || {
    ...allPosts[0],
    image: undefined,
  };
  const descriptorsWithoutCover = postMeta(postWithoutCover);
  assert(
    metaContent(descriptorsWithoutCover, "property", "og:type") === "article" &&
      metaContent(descriptorsWithoutCover, "property", "og:image") ===
        `${siteConfig.url}/og/posts/${postWithoutCover.slug}.png`,
    "postMeta generates a dedicated post OG card"
  );
  assert(
    metaContent(descriptorsWithoutCover, "property", "og:site_name") === siteConfig.title &&
      Boolean(metaContent(descriptorsWithoutCover, "property", "article:published_time")),
    "postMeta populates siteName and publishedTime"
  );

  console.log("\n==================================================");
  console.log(`  Verification Complete: ${passedTests} passed, ${failedTests} failed`);
  console.log("==================================================");

  if (failedTests > 0) {
    process.exit(1);
  }
}

verifyContent().catch((err) => {
  console.error("Fatal error during verification:", err);
  process.exit(1);
});
