---
title: 部署一个TelegramBot的Worker中转服务，适用于无法直连官方API的网络环境
published: 2026-12-30
updated: 2026-12-30
pinned: false
description: 部署一个TelegramBot的Worker中转服务，适用于无法直连官方API的网络环境
image: ''
tags: []
draft: false
---

# 相关链接

- [tuanpb99/cf-worker-telegram](https://github.com/tuanpb99/cf-worker-telegram)

# 增强worker.js

~~~js
const TELEGRAM_API_BASE = 'https://api.telegram.org';

function buildCorsHeaders(request) {
  const allowHeaders = request.headers.get('Access-Control-Request-Headers') || 'Content-Type';
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, HEAD',
    'Access-Control-Allow-Headers': allowHeaders,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...buildCorsHeaders(request), 'Access-Control-Max-Age': '86400' },
      });
    }

    const url = new URL(request.url);
    const pathParts = url.pathname.split('/').filter(Boolean);
    if (pathParts.length === 0) {
      return new Response('Not Found', { status: 404 });
    }

    // 1. 保留双向 Webhook 转发（/botRedirect），仅在配置了环境变量时启用
    if (pathParts[0] === 'botRedirect') {
      if (!env.BOT_UPDATE_FORWARD_URL) {
        return new Response('Webhook forwarding is not configured', { status: 404 });
      }
      if (env.WEBHOOK_SECRET_TOKEN) {
        const incomingSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
        if (incomingSecret !== env.WEBHOOK_SECRET_TOKEN) {
          return new Response('Forbidden', { status: 403 });
        }
      }

      const forwardUrl = new URL(env.BOT_UPDATE_FORWARD_URL);
      const extraPath = pathParts.slice(1).join('/');
      if (extraPath) {
        forwardUrl.pathname = `${forwardUrl.pathname.replace(/\/$/, '')}/${extraPath}`;
      }
      for (const [k, v] of url.searchParams.entries()) {
        forwardUrl.searchParams.append(k, v);
      }

      const forwardHeaders = new Headers(request.headers);
      forwardHeaders.delete('host');

      try {
        const forwardRes = await fetch(forwardUrl.toString(), {
          method: request.method,
          headers: forwardHeaders,
          redirect: 'follow',
          body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : undefined,
        });
        return new Response(forwardRes.body, forwardRes);
      } catch (err) {
        return new Response(`Error forwarding webhook: ${err.message}`, { status: 502 });
      }
    }

    // 2. Token 白名单校验（从 Worker Secret ALLOWED_BOT_TOKENS 读取，多个用逗号分隔）
    const allowedTokens = (env.ALLOWED_BOT_TOKENS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (allowedTokens.length === 0) {
      return new Response('ALLOWED_BOT_TOKENS is not configured', { status: 500 });
    }

    // 3. 校验 Telegram Bot API 路径：/bot<TOKEN>/<method> 或 /file/bot<TOKEN>/<file_path>
    const isFileReq = pathParts[0] === 'file';
    const botSegment = isFileReq ? pathParts[1] : pathParts[0];
    const hasMethodOrPath = isFileReq ? pathParts.length >= 3 : pathParts.length >= 2;
    if (!botSegment || !botSegment.startsWith('bot') || !hasMethodOrPath) {
      return new Response('Invalid request format', { status: 400 });
    }

    const token = botSegment.slice(3);
    if (!allowedTokens.includes(token)) {
      return new Response('Forbidden', { status: 403 });
    }

    // 4. 透传请求到 api.telegram.org
    const telegramUrl = `${TELEGRAM_API_BASE}${url.pathname}${url.search}`;
    const headers = new Headers(request.headers);
    headers.delete('host');
    const contentType = headers.get('Content-Type');
    if (contentType && contentType.startsWith('application/json') && !contentType.includes('charset')) {
      headers.set('Content-Type', 'application/json; charset=UTF-8');
    }

    try {
      const tgRes = await fetch(telegramUrl, {
        method: request.method,
        headers,
        redirect: 'follow',
        body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : undefined,
      });

      const res = new Response(tgRes.body, tgRes);
      for (const [k, v] of Object.entries(buildCorsHeaders(request))) {
        res.headers.set(k, v);
      }
      return res;
    } catch (err) {
      return new Response(`Error proxying request: ${err.message}`, { status: 502 });
    }
  },
};
~~~
可配置环境变量如下：
- `ALLOWED_BOT_TOKENS`(必备)：允许转发的 Bot Token 列表，多个用英文逗号分隔
- `BOT_UPDATE_FORWARD_URL`：Webhook 转发目标地址（不配时 /botRedirect 直接返回 404，零暴露面）；支持子路径透传（如 /botRedirect/bot1）
- `WEBHOOK_SECRET_TOKEN`：配合 Telegram setWebhook 的 secret_token 参数使用，在 Worker 边缘层校验 X-Telegram-Bot-Api-Secret-Token 请求头，防止公网伪造请求打到你的后端
