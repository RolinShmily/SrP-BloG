/**
 * IndexNow 自动提交脚本
 * 直接复用 src/lib/sitemap.ts 的 URL 生成逻辑，对比 .last-urls.json
 * 检测新增 URL 并提交到 IndexNow API，无需执行完整站点构建。
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { siteConfig } from "../src/config/site";
import { getAllPosts, getAllTags } from "../src/lib/content/provider";
import { buildSitemapEntries } from "../src/lib/sitemap";

const defaultHost = new URL(siteConfig.url).hostname;
const indexNowConfig = siteConfig.seo?.indexNow;

const CONFIG = {
  enabled: indexNowConfig?.enabled ?? true,
  key: process.env.INDEXNOW_KEY || indexNowConfig?.key || "",
  host: process.env.INDEXNOW_HOST || defaultHost,
  apiUrl:
    process.env.INDEXNOW_API_URL ||
    indexNowConfig?.apiUrl ||
    "https://api.indexnow.org/indexnow",
  batchSize: indexNowConfig?.batchSize || 10000,
  lastUrlsFile: ".last-urls.json",
  dryRun: process.argv.includes("--dry-run"),
};

interface LastUrlsRecord {
  urls?: unknown;
  timestamp?: number;
}

/** 仅提交本站域名下的 URL */
function isOwnHost(url: string): boolean {
  return (
    url.startsWith(`https://${CONFIG.host}/`) ||
    url.startsWith(`http://${CONFIG.host}/`)
  );
}

/** 直接从 content/ 计算当前全部可索引 URL（与 /sitemap.xml 同源） */
async function collectCurrentUrls(): Promise<string[]> {
  const [posts, tags] = await Promise.all([
    getAllPosts("zh", { includeDrafts: false }),
    getAllTags("zh", { includeDrafts: false }),
  ]);

  return buildSitemapEntries(posts, tags)
    .map((entry) => entry.url)
    .sort();
}

/** 加载上次保存的 URL 列表 */
async function loadLastUrls(): Promise<string[]> {
  const lastUrlsPath = join(process.cwd(), CONFIG.lastUrlsFile);

  if (!existsSync(lastUrlsPath)) {
    return [];
  }

  const content = await readFile(lastUrlsPath, "utf-8");
  let data: LastUrlsRecord;
  try {
    data = JSON.parse(content) as LastUrlsRecord;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`无法解析 ${CONFIG.lastUrlsFile}: ${reason}`);
  }

  if (!Array.isArray(data.urls)) {
    throw new Error(`${CONFIG.lastUrlsFile} 缺少有效的 urls 数组`);
  }

  return data.urls.filter((item): item is string => typeof item === "string");
}

/** 保存当前 URL 列表 */
async function saveUrls(urls: string[]): Promise<void> {
  const lastUrlsPath = join(process.cwd(), CONFIG.lastUrlsFile);
  await writeFile(
    lastUrlsPath,
    JSON.stringify({ urls, timestamp: Date.now() }, null, 2)
  );
}

/** 获取新增的 URL */
function getNewUrls(currentUrls: string[], lastUrls: string[]): string[] {
  const lastUrlsSet = new Set(lastUrls);
  return currentUrls.filter((url) => !lastUrlsSet.has(url));
}

/** 提交 URL 到 IndexNow API；任意批次失败时抛错，避免误更新 .last-urls.json */
async function submitToIndexNow(urls: string[]): Promise<void> {
  const { key, host, apiUrl, batchSize } = CONFIG;
  const keyLocation = `https://${host}/${key}.txt`;

  for (let i = 0; i < urls.length; i += batchSize) {
    const batchIndex = Math.floor(i / batchSize) + 1;
    const batch = urls.slice(i, i + batchSize);

    console.log(`\n提交第 ${batchIndex} 批 (${batch.length} 个 URL)...`);

    const payload = {
      host,
      key,
      keyLocation,
      urlList: batch,
    };

    let response: Response;
    try {
      response = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`第 ${batchIndex} 批请求 ${apiUrl} 失败: ${reason}`);
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `第 ${batchIndex} 批提交失败: ${response.status} ${response.statusText}${errorText ? ` - ${errorText}` : ""}`
      );
    }

    console.log(`✓ 第 ${batchIndex} 批提交成功 (HTTP ${response.status})`);
  }
}

async function main(): Promise<void> {
  console.log("IndexNow 自动提交脚本");
  console.log("======================\n");

  if (!CONFIG.enabled) {
    console.log("IndexNow 未启用 (siteConfig.seo.indexNow.enabled = false)，跳过提交。");
    return;
  }

  if (!CONFIG.key) {
    throw new Error("siteConfig.seo.indexNow.key 为空，无法提交。");
  }

  console.log(`站点: ${CONFIG.host}`);
  console.log(`Key: ${CONFIG.key}`);
  if (CONFIG.dryRun) {
    console.log("模式: dry-run（仅预览变更，不提交请求、不写入记录）");
  }
  console.log("");

  const sitemapUrls = await collectCurrentUrls();
  const currentUrls = sitemapUrls.filter(isOwnHost);
  if (currentUrls.length !== sitemapUrls.length) {
    console.log(`已过滤 ${sitemapUrls.length - currentUrls.length} 个非本站域名 URL\n`);
  }
  console.log(`当前共有 ${currentUrls.length} 个 URL\n`);

  const lastUrls = await loadLastUrls();
  console.log(`上次记录: ${lastUrls.length} 个 URL`);

  const newUrls = getNewUrls(currentUrls, lastUrls);
  const currentUrlsSet = new Set(currentUrls);
  const removedUrls = lastUrls.filter((url) => !currentUrlsSet.has(url));
  const hasChanges = newUrls.length > 0 || removedUrls.length > 0;

  if (!hasChanges) {
    console.log("\n没有 URL 变化，跳过提交");
    return;
  }

  if (newUrls.length === 0) {
    console.log(`\n没有新 URL（删除了 ${removedUrls.length} 个旧 URL），跳过 IndexNow 提交`);
  } else {
    console.log(`\n发现 ${newUrls.length} 个新 URL:`);
    newUrls.slice(0, 10).forEach((url) => console.log(`  + ${url}`));
    if (newUrls.length > 10) {
      console.log(`  ... 还有 ${newUrls.length - 10} 个`);
    }
    if (removedUrls.length > 0) {
      console.log(`同时移除了 ${removedUrls.length} 个旧 URL:`);
      removedUrls.slice(0, 10).forEach((url) => console.log(`  - ${url}`));
      if (removedUrls.length > 10) {
        console.log(`  ... 还有 ${removedUrls.length - 10} 个`);
      }
    }

    if (!CONFIG.dryRun) {
      await submitToIndexNow(newUrls);
    }
  }

  if (CONFIG.dryRun) {
    console.log("\n[dry-run] 已跳过 IndexNow 提交与 .last-urls.json 写入");
    return;
  }

  await saveUrls(currentUrls);
  console.log("\n完成! 已更新 URL 记录");
}

main().catch((error) => {
  console.error("发生错误:", error instanceof Error ? error.message : error);
  process.exit(1);
});
