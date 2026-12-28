import { CONFIG, normalizeHttpsBase, updateBases } from './config.js';

function failure(code, status = 0) {
  return Object.assign(new Error(code), {code, status});
}

// The deadline includes response streaming, not just the initial headers.
async function deadline(ms, work, parent) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  parent?.addEventListener('abort', abort, {once:true});
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(failure('TIMEOUT'));
          controller.abort();
        }, ms);
      }),
      work(controller.signal)
    ]);
  } finally {
    parent?.removeEventListener('abort', abort);
    clearTimeout(timer);
    controller.abort();
  }
}

async function bytes(response, limit) {
  if (!response.ok) throw failure('HTTP_' + response.status, response.status);
  if (Number(response.headers.get('content-length')) > limit) throw failure('TOO_LARGE');
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > limit) throw failure('TOO_LARGE');
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

const decodeText = data => new TextDecoder('utf-8', {fatal: true}).decode(data);
const policy = {credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer'};

function createNetwork(options = {}, fetcher = globalThis.fetch.bind(globalThis)) {
  const bases = updateBases(options);
  const timeout = CONFIG.updates.timeoutMs;
  const limits = new Map([
    ['catalog.json', 262144], ['catalog.sig', 2048],
    ['version.json', 65536], ['version.sig', 2048],
    ['vocabulary.json', 12 * 1024 * 1024], ['web-update.zip', 32 * 1024 * 1024]
  ]);

  // A validator runs inside each attempt. HTTP 200 with bad bytes falls through.
  function attempt(base, validate) {
    return deadline(timeout, async signal => {
      async function get(name) {
        const limit = limits.get(name) ?? (typeof name === 'string' &&
          /^books\/[a-z][a-z0-9-]{0,63}\.json$/.test(name) ? 12 * 1024 * 1024 : 0);
        if (!limit) throw failure('UNKNOWN_RESOURCE');
        const response = await fetcher(base + '/' + name, {...policy, signal});
        return bytes(response, limit);
      }
      return validate(get);
    });
  }

  async function first(validate) {
    const errors = [];
    for (const base of bases) {
      try {
        return await attempt(base, validate);
      } catch (error) {
        errors.push({base, code: error.code || 'NETWORK'});
      }
    }
    throw Object.assign(failure(bases.length ? 'OFFLINE' : 'NO_SOURCE'), {errors});
  }

  // Never route authenticated requests through public mirrors. The caller must
  // persist explicit approval of the exact proxy base separately from the PAT.
  async function github(path, {apiBaseUrl = CONFIG.github.apiBaseUrl, approvedBase,
      token, method = 'GET', body, signal: operation, objectFormat = false} = {}) {
    const base = normalizeHttpsBase(apiBaseUrl);
    if (base !== CONFIG.github.apiBaseUrl && approvedBase !== base) throw failure('UNTRUSTED_API');
    if (!/^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\\#\s]*)?$/.test(path) ||
        !['GET','PUT'].includes(method)) throw failure('INVALID_REQUEST');
    const url = new URL(base + path);
    if (!url.href.startsWith(base + '/repos/') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path) ||
        /%2e|%2f|%5c/i.test(path.split('?')[0])) throw failure('INVALID_PATH');
    if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw failure('INVALID_TOKEN');
    return deadline(CONFIG.github.timeoutMs, async signal => {
      const headers = {Accept: objectFormat ? 'application/vnd.github.object+json' : 'application/vnd.github+json',
        Authorization: 'Bearer ' + token};
      // A multi-request sync shares one deadline, including any PUT in flight.
      if (operation?.aborted) throw failure('TIMEOUT');
      const init = {...policy, signal, method, headers};
      if (method === 'PUT') {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await fetcher(url.href, init);
      const raw = await bytes(response, CONFIG.storage.importLimitBytes * 2);
      return {status: response.status, data: raw.length ? JSON.parse(decodeText(raw)) : null};
    }, operation);
  }

  async function diagnose(validate, apiBaseUrl = CONFIG.github.apiBaseUrl) {
    const probe = async (base, task) => {
      const start = performance.now();
      let code = 'OK';
      try { await task(); } catch (error) { code = error.code || 'NETWORK'; }
      return {base, code, ok: code === 'OK', ms: Math.round(performance.now() - start)};
    };
    const checks = bases.map(base => probe(base, () => attempt(base, validate)));
    // Anonymous connectivity only. Authentication is tested by githubSync.
    checks.push(probe('GitHub API', () => deadline(timeout, async signal => {
      const url = normalizeHttpsBase(apiBaseUrl) + '/rate_limit';
      const data = await bytes(await fetcher(url, {...policy, signal}), 65536);
      if (!JSON.parse(decodeText(data)).resources) throw failure('INVALID_API');
    })));
    return Promise.all(checks);
  }
  return Object.freeze({first, github, diagnose});
}

export { createNetwork, decodeText };
