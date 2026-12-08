const CONVERT_PATH = '/api/format-convert';
const MAX_UPLOAD = 20 * 1024 * 1024;
const FORMATS = new Set(['epub', 'azw3', 'mobi', 'pdf', 'txt', 'docx']);
const PRIVATE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function reply(payload, status = 200) {
  return Response.json(payload, { status, headers: PRIVATE_HEADERS });
}

function unavailable(isHealthCheck, retryable) {
  const error = retryable ? '转换服务正在启动或暂时不可用，请稍后重试。' : '格式互转服务尚未启用。';
  return reply({ ...(isHealthCheck && { available: false }), error, retryable }, 503);
}

async function convert(request, url, env) {
  const isHealthCheck = request.method === 'GET';
  if (!isHealthCheck && request.method !== 'POST') return reply({ error: '不支持此请求。' }, 405);
  if (!URL.canParse(env.CONVERTER_ORIGIN) || !env.CONVERTER_TOKEN) return unavailable(isHealthCheck, false);
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return reply({ error: '请在纸间网站使用格式互转。' }, 403);

  const upstreamUrl = new URL(CONVERT_PATH, env.CONVERTER_ORIGIN);
  if (upstreamUrl.protocol !== 'https:') return unavailable(isHealthCheck, false);
  if (!isHealthCheck) {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if (!FORMATS.has(from) || !FORMATS.has(to) || from === to) return reply({ error: '请选择两种不同的支持格式。' }, 400);
    if (!request.body) return reply({ error: '请选择要转换的文件。' }, 400);
    if (Number(request.headers.get('Content-Length')) > MAX_UPLOAD) return reply({ error: '文件超过 20 MB。' }, 413);
    upstreamUrl.search = new URLSearchParams({ from, to }).toString();
  }
  const client = request.headers.get('CF-Connecting-IP');
  const limiter = isHealthCheck ? env.FORMAT_HEALTH_LIMIT : env.FORMAT_LIMIT;
  if (client && limiter) {
    const allowed = await limiter.limit({ key: client });
    if (!allowed.success) return reply({ error: '请求太频繁，请稍后重试。', retryable: true }, 429);
  }

  const headers = new Headers({ 'X-Converter-Token': env.CONVERTER_TOKEN });
  if (!isHealthCheck) headers.set('Content-Type', 'application/octet-stream');
  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      body: isHealthCheck ? undefined : request.body,
      redirect: 'error',
      signal: AbortSignal.timeout(isHealthCheck ? 9000 : 100000),
    });
  } catch {
    return unavailable(isHealthCheck, true);
  }

  const contentType = upstream.headers.get('Content-Type') || '';
  const isJson = /^application\/json(?:\s*;|$)/iu.test(contentType);
  if (isJson && (isHealthCheck || !upstream.ok)) {
    const result = await upstream.json().catch(() => null);
    if (upstream.ok && result?.available === true && isHealthCheck) return reply({ available: true });
    if (upstream.status === 401) return unavailable(isHealthCheck, false);
    if (!isHealthCheck && upstream.status === 504) return reply({ error: '转换时间过长，请缩小文件后重试。' }, 504);
    if (upstream.status >= 400 && upstream.status < 500 && typeof result?.error === 'string') {
      return reply({ error: result.error, retryable: upstream.status === 429 }, upstream.status);
    }
  } else if (upstream.ok && !isHealthCheck && /^(application\/(?!json)|text\/plain)/iu.test(contentType)) {
    return new Response(upstream.body, {
      headers: { ...PRIVATE_HEADERS, 'Content-Type': contentType, 'Content-Disposition': 'attachment' },
    });
  } else {
    await upstream.body?.cancel();
  }
  return unavailable(isHealthCheck, true);
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    return url.pathname === CONVERT_PATH ? convert(request, url, env) : env.ASSETS.fetch(request);
  },
};
