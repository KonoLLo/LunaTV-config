
/**
 * LunaTV Proxy V2.0
 * Cloudflare Workers 私人长期自用版
 * 无第三方依赖
 */

// ==================== 基础配置 ====================

const SOURCES = Object.freeze({
  jin18: 'https://raw.githubusercontent.com/KonoLLo/LunaTV-config/refs/heads/main/jin18.json',
  jingjian: 'https://raw.githubusercontent.com/KonoLLo/LunaTV-config/refs/heads/main/jingjian.json',
  full: 'https://raw.githubusercontent.com/KonoLLo/LunaTV-config/refs/heads/main/LunaTV-config.json'
});

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, Authorization',
  'Access-Control-Max-Age': '86400'
};

// 配置缓存：30分钟
const FRESH = 1800;

// 旧缓存保留：24小时
const STALE = 86400;

// 请求超时：9秒
const TIMEOUT = 9000;

const memory = new Map();

// ==================== 响应处理 ====================

function reply(
  body,
  status = 200,
  type = 'application/json; charset=utf-8'
) {
  return new Response(body, {
    status,
    headers: {
      ...CORS,
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    }
  });
}

function fail(status, error) {
  return reply(JSON.stringify({ error }), status);
}

// ==================== 超时控制 ====================

async function timedFetch(url, options = {}) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    TIMEOUT
  );

  const { consume, ...fetchOptions } = options;

  try {
    const response = await fetch(url, {
      ...fetchOptions,
      redirect: 'manual',
      signal: controller.signal
    });

    return await consume(response);
  } finally {
    clearTimeout(timer);
  }
}

// ==================== 配置缓存 ====================

async function config(source, env, ctx) {
  const key = 'v2:' + source;

  let old = memory.get(key);

  // 读取 KV 缓存
  if (!old && env.KV) {
    try {
      old = await env.KV.get(key, 'json');
    } catch {}
  }

  // 使用有效缓存
  if (
    old &&
    Date.now() - old.time < FRESH * 1000
  ) {
    memory.set(key, old);
    return old.data;
  }

  try {
    const data = await timedFetch(SOURCES[source], {
      consume: async response => {
        if (!response.ok) {
          throw new Error('Upstream error');
        }

        return response.json();
      }
    });

    if (!data || typeof data !== 'object') {
      throw new Error('Invalid configuration');
    }

    const entry = {
      time: Date.now(),
      data
    };

    memory.set(key, entry);

    // 异步写入 KV，不阻塞响应
    if (env.KV) {
      ctx.waitUntil(
        env.KV.put(
          key,
          JSON.stringify(entry),
          { expirationTtl: STALE }
        ).catch(() => {})
      );
    }

    return data;

  } catch (error) {

    // GitHub 请求失败时回退到旧缓存
    if (
      old &&
      Date.now() - old.time < STALE * 1000
    ) {
      return old.data;
    }

    throw error;
  }
}

// ==================== URL 处理 ====================

function unwrap(value) {
  const url = new URL(value);
  const nested = url.searchParams.get('url');

  return nested && /^https?:\/\//i.test(nested)
    ? nested
    : value;
}

// 递归处理配置中的 api 字段
function walk(obj, fn) {
  if (Array.isArray(obj)) {
    return obj.map(value => walk(value, fn));
  }

  if (obj && typeof obj === 'object') {
    return Object.fromEntries(
      Object.entries(obj).map(([key, value]) => [
        key,
        key === 'api' && typeof value === 'string'
          ? fn(value)
          : walk(value, fn)
      ])
    );
  }

  return obj;
}

// ==================== Base58 编码 ====================

function base58(data) {
  const bytes = new TextEncoder().encode(
    JSON.stringify(data)
  );

  const alphabet =
    '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

  let number = 0n;

  // 分块转换，减少 BigInt 运算次数
  for (let i = 0; i < bytes.length; i += 6) {
    let part = 0;
    const end = Math.min(i + 6, bytes.length);

    for (let j = i; j < end; j++) {
      part = part * 256 + bytes[j];
    }

    number =
      (number << BigInt(8 * (end - i))) +
      BigInt(part);
  }

  const radix = 58n ** 8n;
  const chunks = [];

  while (number) {
    let remainder = number % radix;
    number /= radix;

    let text = '';

    do {
      text =
        alphabet[Number(remainder % 58n)] +
        text;

      remainder /= 58n;
    } while (remainder);

    chunks.push(
      number ? text.padStart(8, '1') : text
    );
  }

  let zeros = 0;

  while (
    zeros < bytes.length &&
    bytes[zeros] === 0
  ) {
    zeros++;
  }

  return (
    '1'.repeat(zeros) +
    chunks.reverse().join('')
  );
}

// ==================== 安全验证 ====================

function validTarget(value) {
  const url = new URL(value);

  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.includes('.') ||
    /^\d|^\[|\.(localhost|local|internal)$/i.test(
      url.hostname
    )
  ) {
    throw new Error('Invalid target');
  }

  return url;
}

// Token 鉴权
function authorized(request, url, env) {
  return (
    !env.ACCESS_TOKEN ||
    url.searchParams.get('token') ===
      env.ACCESS_TOKEN ||
    request.headers.get('Authorization') ===
      'Bearer ' + env.ACCESS_TOKEN
  );
}

// ==================== API 中转代理 ====================

async function proxy(request, url, env, ctx) {
  let target;

  try {
    target = validTarget(
      url.searchParams.get('url')
    );
  } catch {
    return fail(400, 'Invalid target URL');
  }

  // 防止代理递归
  if (target.origin === url.origin) {
    return fail(400, 'Self proxy blocked');
  }

  // 额外允许的域名
  const hosts = new Set(
    (env.ALLOWED_HOSTS || '')
      .split(',')
      .map(value => value.trim().toLowerCase())
      .filter(Boolean)
  );

  // 自动从配置源提取 API 域名
  const results = await Promise.allSettled(
    Object.keys(SOURCES).map(source =>
      config(source, env, ctx)
    )
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      walk(result.value, value => {
        try {
          hosts.add(
            validTarget(unwrap(value)).hostname
          );
        } catch {}

        return value;
      });
    }
  }

  // 禁止代理非白名单域名
  if (!hosts.has(target.hostname)) {
    return fail(403, 'Target host not allowed');
  }

  // 仅转发必要请求头
  const headers = new Headers();

  for (const key of [
    'accept',
    'accept-language',
    'range',
    'if-none-match',
    'if-modified-since'
  ]) {
    if (request.headers.has(key)) {
      headers.set(
        key,
        request.headers.get(key)
      );
    }
  }

  try {
    return await timedFetch(target.href, {
      method: request.method,
      headers,

      consume: async response => {

        // 禁止上游重定向绕过白名单
        if (
          response.status >= 300 &&
          response.status < 400 &&
          response.status !== 304
        ) {
          return fail(
            502,
            'Upstream redirect blocked'
          );
        }

        const outputHeaders = new Headers({
          ...CORS,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy':
            "default-src 'none'; sandbox"
        });

        for (const key of [
          'content-type',
          'content-range',
          'accept-ranges',
          'etag',
          'last-modified'
        ]) {
          if (response.headers.has(key)) {
            outputHeaders.set(
              key,
              response.headers.get(key)
            );
          }
        }

        // 防止代理页面执行 HTML 脚本
        if (
          (response.headers.get('content-type') || '')
            .includes('text/html')
        ) {
          outputHeaders.set(
            'Content-Type',
            'text/plain; charset=utf-8'
          );
        }

        const body =
          request.method === 'HEAD' ||
          [204, 205, 304].includes(response.status)
            ? null
            : await response.arrayBuffer();

        return new Response(body, {
          status: response.status,
          headers: outputHeaders
        });
      }
    });

  } catch {
    return fail(
      502,
      'Upstream unavailable or timeout'
    );
  }
}

// ==================== 首页 UI ====================

const HOME = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport"
        content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">

  <title>LunaTV Proxy</title>

  <style>
    :root {
      color-scheme: light dark;
      --bg: #f5f5f7;
      --card: #ffffff;
      --text: #202124;
      --muted: #86868b;
      --border: #e5e5e7;
      --accent: #526b91;
      --input: #f8f8fa;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #101114;
        --card: #191b20;
        --text: #e8e9ed;
        --muted: #92959e;
        --border: #2d3037;
        --accent: #526b91;
        --input: #14161a;
      }
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 48px 20px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system,
        BlinkMacSystemFont, "Segoe UI",
        sans-serif;
      font-size: 14px;
      line-height: 1.6;
    }

    main {
      max-width: 520px;
      margin: 0 auto;
    }

    header {
      margin-bottom: 28px;
    }

    h1 {
      margin: 0;
      font-size: 30px;
      font-weight: 650;
      letter-spacing: -1.2px;
    }

    .version {
      font-size: 12px;
      font-weight: 400;
      color: var(--muted);
      letter-spacing: 0;
    }

    .subtitle {
      margin: 5px 0 0;
      color: var(--muted);
    }

    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
    }

    .field {
      margin-bottom: 18px;
    }

    label {
      display: block;
      margin-bottom: 7px;
      font-size: 13px;
      font-weight: 500;
    }

    input, select, textarea {
      width: 100%;
      padding: 12px;
      font: inherit;
      color: var(--text);
      background: var(--input);
      border: 1px solid var(--border);
      border-radius: 8px;
      outline: none;
    }

    input:focus,
    select:focus,
    textarea:focus {
      border-color: var(--accent);
    }

    textarea {
      min-height: 96px;
      resize: vertical;
      font-family: monospace;
      font-size: 12px;
      word-break: break-all;
    }

    button {
      width: 100%;
      padding: 13px;
      color: #fff;
      background: var(--accent);
      border: none;
      border-radius: 8px;
      font: inherit;
      font-weight: 500;
      cursor: pointer;
    }

    button:active {
      opacity: .8;
    }

    .hint {
      margin: 7px 0 0;
      font-size: 12px;
      color: var(--muted);
    }

    footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-top: 20px;
      font-size: 12px;
      color: var(--muted);
    }

    a {
      color: var(--muted);
      text-decoration: none;
    }

    .status {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #38a169;
      margin-right: 6px;
    }

    @media (max-width: 480px) {
      body {
        padding: 28px 16px;
      }

      .panel {
        padding: 20px;
      }
    }
  </style>
</head>

<body>
  <main>

    <header>
      <h1>
        LunaTV Proxy
        <span class="version">V2.0</span>
      </h1>

      <p class="subtitle">
        私人订阅 · 轻量中转服务
      </p>
    </header>

    <section class="panel">

      <div class="field">
        <label for="source">配置源</label>

        <select id="source">
          <option value="jin18">
            精简版
          </option>

          <option value="jingjian">
            精简版 + 成人
          </option>

          <option value="full">
            完整版
          </option>
        </select>
      </div>

      <div class="field">
        <label for="format">订阅格式</label>

        <select id="format">
          <option value="0">
            原始 JSON
          </option>

          <option value="1">
            代理 JSON
          </option>

          <option value="2">
            原始 Base58
          </option>

          <option value="3" selected>
            代理 Base58
          </option>
        </select>
      </div>

      <div class="field">
        <label for="token">访问 Token</label>

        <input
          id="token"
          type="password"
          autocomplete="off"
          placeholder="未设置则留空"
        >

        <p class="hint">
          请勿向他人分享包含 Token 的链接。
        </p>
      </div>

      <div class="field">
        <label for="prefix">
          自定义代理前缀
        </label>

        <input
          id="prefix"
          placeholder="默认使用当前域名"
          autocomplete="off"
        >
      </div>

      <div class="field">
        <label for="output">订阅地址</label>

        <textarea
          id="output"
          readonly
          spellcheck="false"
        ></textarea>
      </div>

      <button id="copy">
        复制订阅链接
      </button>

    </section>

    <footer>
      <span>
        <span class="status"></span>
        Worker 已响应
      </span>

      <a href="/health">健康检查</a>

      <span>Private Edition</span>
    </footer>

  </main>

  <script>
    const $ = id =>
      document.getElementById(id);

    function update() {
      const url = new URL(
        '/',
        location.origin
      );

      for (const key of [
        'source',
        'format',
        'token',
        'prefix'
      ]) {
        if ($(key).value) {
          url.searchParams.set(
            key,
            $(key).value
          );
        }
      }

      $('output').value = url.href;
    }

    for (const key of [
      'source',
      'format',
      'token',
      'prefix'
    ]) {
      $(key).addEventListener(
        'input',
        update
      );
    }

    $('copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(
          $('output').value
        );

        $('copy').textContent = '已复制';

        setTimeout(() => {
          $('copy').textContent =
            '复制订阅链接';
        }, 1500);

      } catch {
        $('output').select();

        $('copy').textContent =
          '请手动复制';
      }
    };

    update();
  </script>
</body>
</html>
`;

// ==================== Worker 统一入口 ====================

export default {

  async fetch(request, env, ctx) {

    const url = new URL(request.url);

    // CORS 预检请求
    if (request.method === 'OPTIONS') {
      return reply(null, 204);
    }

    // 限制请求方法
    if (
      !['GET', 'HEAD'].includes(request.method)
    ) {
      return fail(405, 'Method not allowed');
    }

    // 健康检查
    if (url.pathname === '/health') {
      return reply('OK', 200, 'text/plain');
    }

    // 返回首页
    if (
      !url.searchParams.has('url') &&
      !url.searchParams.has('format')
    ) {
      return reply(
        HOME,
        200,
        'text/html; charset=utf-8'
      );
    }

    // 私人访问鉴权
    if (!authorized(request, url, env)) {
      return fail(401, 'Unauthorized');
    }

    // API 中转请求
    if (url.searchParams.has('url')) {
      return proxy(request, url, env, ctx);
    }

    // 配置源
    const source =
      url.searchParams.get('source') || 'full';

    if (!Object.hasOwn(SOURCES, source)) {
      return fail(400, 'Invalid source');
    }

    // 兼容旧版格式参数
    const aliases = {
      raw: '0',
      proxy: '1',
      base58: '2',
      'proxy-base58': '3'
    };

    const raw = url.searchParams.get('format');

    const format = Object.hasOwn(aliases, raw)
      ? aliases[raw]
      : raw;

    if (
      !['0', '1', '2', '3'].includes(format)
    ) {
      return fail(400, 'Invalid format');
    }

    try {

      let data = await config(
        source,
        env,
        ctx
      );

      // 添加代理前缀
      if (format === '1' || format === '3') {

        const proxyURL = new URL(
          '/',
          url.origin
        );

        if (env.ACCESS_TOKEN) {
          proxyURL.searchParams.set(
            'token',
            env.ACCESS_TOKEN
          );
        }

        const prefix =
          url.searchParams.get('prefix') ||
          proxyURL.href +
          (proxyURL.search ? '&' : '?') +
          'url=';

        data = walk(data, value => {
          try {
            return (
              prefix +
              encodeURIComponent(unwrap(value))
            );
          } catch {
            return value;
          }
        });
      }

      // Base58 输出
      if (format === '2' || format === '3') {
        return reply(
          base58(data),
          200,
          'text/plain; charset=utf-8'
        );
      }

      // JSON 输出
      return reply(JSON.stringify(data));

    } catch {
      return fail(
        502,
        'Configuration source unavailable'
      );
    }
  }
};
