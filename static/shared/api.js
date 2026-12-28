(function (window, document) {
  'use strict';

  // 直连接口由页面清单提供，按页加载的模块只注册需要转换的操作。
  const handlers = Object.create(null);
  var DEFAULT_TIMEOUT = 15000;
  var authRedirecting = false;
  var authInvalidEventSent = false;
  var inflightGets = new Map();
  var recentGets = new Map();
  var readCacheEpoch = 0;

  function getCacheTtl(url) {
    var path = String(url || '').split('?', 1)[0];
    if (/\/api\/(?:workbench\/snapshot|devices)$/.test(path)) return 60000;
    if (/\/api\/(?:alas\/status|admin\/dashboard\/snapshot|admin\/overview\/alas)$/.test(path)) return 120000;
    return 0;
  }

  function clonePayload(payload) {
    if (payload === undefined || payload === null) return payload;
    try { return JSON.parse(JSON.stringify(payload)); } catch (error) { return payload; }
  }

  function config() {
    return window.ScrcpyGateConfig || {};
  }

  function routes() {
    var value = config().endpoints;
    return value && typeof value === 'object' ? value : {};
  }

  function createError(code, message, detail) {
    var error = new Error(message || code);
    error.name = 'ScrcpyGateApiError';
    error.code = code;
    error.detail = detail || null;
    return error;
  }

  function scheduleAuthenticationRedirect() {
    if (window.location.pathname === '/login') return;
    if (!authRedirecting) {
      authRedirecting = true;
      window.setTimeout(function () { window.location.replace('/login'); }, 0);
    }
  }

  function handleAuthenticationInvalid() {
    if (window.location.pathname === '/login') return;
    if (!authInvalidEventSent) {
      authInvalidEventSent = true;
      try { document.dispatchEvent(new CustomEvent('scrcpygate:auth-invalid')); } catch (error) {}
    }
    scheduleAuthenticationRedirect();
  }

  // A WebSocket can discover session expiry without an HTTP 401.  Consume the
  // same event as HTTP failures so cleanup and the one-shot redirect stay in
  // one lifecycle, regardless of which transport noticed the expiry first.
  if (document && typeof document.addEventListener === 'function') {
    document.addEventListener('scrcpygate:auth-invalid', function () {
      authInvalidEventSent = true;
      scheduleAuthenticationRedirect();
    });
  }

  function baseUrl() {
    var base = config().baseUrl || '';
    return String(base).replace(/\/$/, '');
  }

  function allowedApiOrigins() {
    var value = config().allowedApiOrigins || config().apiAllowedOrigins || [];
    if (typeof value === 'string') value = [value];
    return Array.isArray(value) ? value : [];
  }

  function allowedDownloadOrigins() {
    var out = [];
    ['allowedDownloadOrigins', 'allowedExportOrigins', 'downloadAllowedOrigins'].forEach(function (key) {
      var value = config()[key];
      if (typeof value === 'string') value = [value];
      if (Array.isArray(value)) out = out.concat(value);
    });
    return out;
  }

  function normalizeOrigin(origin) {
    try {
      return new URL(String(origin), window.location.origin).origin;
    } catch (error) {
      return '';
    }
  }

  function assertAllowedUrl(url) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw createError('API_URL_INVALID', '接口地址协议无效');
    }
    if (url.origin === window.location.origin) return;
    var allowed = allowedApiOrigins().map(normalizeOrigin).filter(Boolean);
    if (allowed.indexOf(url.origin) === -1) {
      throw createError('API_ORIGIN_NOT_ALLOWED', '接口来源未被允许：' + url.origin);
    }
  }

  function safeDownloadUrl(raw) {
    var value = String(raw == null ? '' : raw).trim();
    if (!value || value === '#') return '';
    try {
      var url = new URL(value, window.location.origin);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      if (url.origin === window.location.origin) return url.href;
      var allowed = allowedDownloadOrigins().map(normalizeOrigin).filter(Boolean);
      return allowed.indexOf(url.origin) >= 0 ? url.href : '';
    } catch (error) {
      return '';
    }
  }

  function buildUrl(path, query) {
    var raw = String(path);
    var joined = /^https?:\/\//i.test(raw) ? raw : baseUrl() + (raw.charAt(0) === '/' ? raw : '/' + raw);
    var url;
    try {
      url = new URL(joined, window.location.origin);
    } catch (error) {
      throw createError('API_URL_INVALID', '接口地址无效');
    }
    assertAllowedUrl(url);
    if (!query || typeof query !== 'object') return url.href;
    Object.keys(query).forEach(function (key) {
      var value = query[key];
      if (value === undefined || value === null || value === '') return;
      if (Array.isArray(value)) {
        value.forEach(function (item) { url.searchParams.append(key, item); });
      } else {
        url.searchParams.append(key, value);
      }
    });
    return url.href;
  }

  function csrfToken() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) return meta.content;
    var match = document.cookie.match(/(?:^|; )csrf_token=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  function retryAfterMs(response) {
    var value = response.headers.get('retry-after');
    if (!value) return 0;
    var seconds = Number(value);
    if (isFinite(seconds) && seconds >= 0) return Math.min(300000, Math.round(seconds * 1000));
    var date = Date.parse(value);
    return isFinite(date) ? Math.max(0, Math.min(300000, date - Date.now())) : 0;
  }

  function parseBody(response) {
    var type = response.headers.get('content-type') || '';
    return response.text().then(function (text) {
      var trimmed = String(text || '').trim();
      if (type.indexOf('application/json') !== -1) {
        if (!trimmed) return null;
        try { return JSON.parse(trimmed); } catch (error) {
          return { __invalidJson: true, __contentType: type, __text: trimmed.slice(0, 240) };
        }
      }
      return {
        __nonJson: true,
        __html: /<\s*!doctype\s+html|<\s*html(?:\s|>)/i.test(trimmed) || type.indexOf('text/html') !== -1,
        __contentType: type,
        __text: trimmed.slice(0, 240)
      };
    });
  }

  var BROWSER_ID_KEY = 'scrcpygate-device-id';

  var cachedDeviceId;

  // 在登录和投屏连接上复用同一浏览器标识。
  function browserDeviceId() {
    if (cachedDeviceId) return cachedDeviceId;
    var value = '';
    try { value = String(window.localStorage.getItem(BROWSER_ID_KEY) || ''); } catch (e) { value = ''; }
    if (!/^b-[0-9a-z]{8,32}$/.test(value)) {
      var random = '';
      try {
        var bytes = new Uint8Array(8);
        if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
        else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
        for (var j = 0; j < bytes.length; j++) random += ('0' + bytes[j].toString(16)).slice(-2);
      } catch (e) {
        random = String(Date.now().toString(16)) + Math.random().toString(16).slice(2, 10);
      }
      value = 'b-' + random.slice(0, 16);
      try { window.localStorage.setItem(BROWSER_ID_KEY, value); } catch (e) {}
    }
    cachedDeviceId = value;
    return value;
  }

  function request(path, options) {
    options = options || {};
    var method = String(options.method || 'GET').toUpperCase();
    var headers = new Headers(options.headers || {});
    headers.set('Accept', options.accept || 'application/json');
    if (options.body instanceof Blob) {
      headers.set('Content-Type', 'application/octet-stream');
    } else if (options.body !== undefined && options.body !== null && !(options.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }
    var token = csrfToken();
    if (token) headers.set('X-CSRF-Token', token);
    // 浏览器稳定设备标识：登录会话列表据此把同一台设备的多条会话归并成一行。
    var deviceId = browserDeviceId();
    if (deviceId) headers.set('X-Device-Id', deviceId);
    var body = options.body;
    if (body !== undefined && body !== null && headers.get('Content-Type') === 'application/json' && typeof body !== 'string') {
      body = JSON.stringify(body);
    }
    var url = buildUrl(path, options.query);
    var coalesce = method === 'GET' && options.coalesce !== false && !options.signal;
    var requestKey = method + ' ' + url;
    if (coalesce && inflightGets.has(requestKey)) return inflightGets.get(requestKey);
    var cacheTtl = method === 'GET' && options.cache !== false ? getCacheTtl(url) : 0;
    var requestEpoch = readCacheEpoch;
    if (cacheTtl && !options.force && recentGets.has(requestKey)) {
      var cached = recentGets.get(requestKey);
      if (Date.now() - cached.at < cacheTtl) return Promise.resolve(clonePayload(cached.payload));
      recentGets.delete(requestKey);
    }
    var controller = window.AbortController ? new AbortController() : null;
    var timeout = options.timeout || DEFAULT_TIMEOUT;
    var timer = controller ? window.setTimeout(function () { controller.abort(); }, timeout) : null;
    var signal = options.signal || (controller && controller.signal);
    var fetchOptions = {
      method: method,
      headers: headers,
      body: body,
      credentials: options.credentials || 'same-origin',
      keepalive: options.keepalive === true,
      signal: signal
    };
    var promise = window.fetch(url, fetchOptions).then(function (response) {
      if (response.ok && options.accept === 'application/zip' &&
          response.headers.get('content-type')?.split(';',1)[0] === 'application/zip') return response.blob();
      return parseBody(response).then(function (payload) {
        var retryMs = retryAfterMs(response);
        if (payload && payload.__invalidJson) {
          throw createError('INVALID_JSON', '数据服务返回了无效 JSON', { status: response.status, retryAfterMs: retryMs, payload: payload });
        }
        if (payload && payload.__nonJson) {
          // Classify gateway status before looking at the body.  WAFs often
          // return an HTML body for 429/444, which used to be mislabeled as a
          // generic challenge and made retry/backoff behavior incorrect.
          var edgeCode = response.status === 429 ? 'RATE_LIMITED' :
            (response.status === 444 ? 'WAF_BLOCKED' :
              (payload.__html ? 'EDGE_CHALLENGE' : 'NON_JSON_RESPONSE'));
          var edgeMessage = edgeCode === 'RATE_LIMITED' ? '请求触发网关频率限制' :
            (edgeCode === 'WAF_BLOCKED' ? '请求被雷池 WAF 拦截' :
              (edgeCode === 'EDGE_CHALLENGE' ? '请求被网关验证页拦截' : '数据服务返回了非 JSON 响应'));
          if (response.status === 401) handleAuthenticationInvalid();
          throw createError(edgeCode, edgeMessage, {
            status: response.status, retryAfterMs: retryMs, contentType: payload.__contentType, preview: payload.__text
          });
        }
        if (!response.ok) {
          if (response.status === 401) handleAuthenticationInvalid();
          var detailBody = payload && payload.detail;
          var message = payload && (payload.message || payload.error)
            || (detailBody && typeof detailBody === 'object' && typeof detailBody.message === 'string' && detailBody.message)
            || (typeof detailBody === 'string' && detailBody)
            || ('请求失败（' + response.status + '）');
          var responseCode = response.status === 429 ? 'RATE_LIMITED' : (response.status === 444 ? 'WAF_BLOCKED' : 'HTTP_ERROR');
          throw createError(responseCode, message, {
            status: response.status, retryAfterMs: retryMs, payload: payload
          });
        }
        if (cacheTtl && requestEpoch === readCacheEpoch) {
          recentGets.set(requestKey, { at: Date.now(), payload: clonePayload(payload) });
          if (recentGets.size > 64) recentGets.delete(recentGets.keys().next().value);
        }
        if ((path === '/api/me' || path === '/api/auth/login') && payload?.csrf_token) {
          document.querySelector('meta[name="csrf-token"]')?.setAttribute('content', payload.csrf_token);
        }
        if (method !== 'GET') invalidateReadCache();
        return payload;
      });
    }).catch(function (error) {
      if (error && error.name === 'AbortError') throw createError('TIMEOUT', '请求超时');
      if (error && error.name === 'ScrcpyGateApiError') throw error;
      throw createError('NETWORK_ERROR', '无法连接数据服务', { cause: error });
    }).finally(function () {
      if (timer) window.clearTimeout(timer);
      if (coalesce && inflightGets.get(requestKey) === promise) inflightGets.delete(requestKey);
    });
    if (coalesce) inflightGets.set(requestKey, promise);
    return promise;
  }

  function invalidateReadCache() {
    // A successful mutation can change devices, permissions, quality, ALAS,
    // alerts, or dashboard aggregates. Do not keep stale snapshots for their
    // normal TTL after the user has just saved a change.
    readCacheEpoch += 1;
    recentGets.clear();
  }

  function replaceParams(path, params) {
    return String(path).replace(/:([A-Za-z0-9_]+)/g, function (_, key) {
      return params && params[key] !== undefined ? encodeURIComponent(params[key]) : ':' + key;
    });
  }

  // 直接在手势事件内调用本地操作，保留移动浏览器的键盘焦点权限。
  async function configured(name, options = {}) {
    if (handlers[name]) return handlers[name](options);
    const route = routes()[name];
    if (!route || !route.path) throw createError('API_NOT_CONFIGURED', '接口尚未配置：' + name);
    const path = replaceParams(route.path, options.params);
    return window.ScrcpyGateApi.request(path, { ...options, method: route.method });
  }

  function payloadList(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.items)) return payload.items;
    if (payload && payload.data && Array.isArray(payload.data)) return payload.data;
    if (payload && payload.data && Array.isArray(payload.data.items)) return payload.data.items;
    return [];
  }

  function errorMessage(error) {
    if (!error) return '请求失败';
    if (error.code === 'API_NOT_CONFIGURED') return '数据接口尚未配置，请先连接后端服务';
    if (error.code === 'API_ORIGIN_NOT_ALLOWED') return '接口来源未被允许，请检查后端接口配置';
    if (error.code === 'API_URL_INVALID') return '接口地址无效，请检查后端接口配置';
    if (error.code === 'TIMEOUT') return '数据服务响应超时，请重试';
    if (error.code === 'NETWORK_ERROR') return '无法连接数据服务，请检查网络或服务状态';
    if (error.code === 'EDGE_CHALLENGE') return '请求被雷池网关拦截，请稍后重试或完成人机验证';
    if (error.code === 'WAF_BLOCKED') return '请求被雷池网关拒绝，请稍后重试';
    if (error.code === 'NON_JSON_RESPONSE') return '网关返回了非数据响应，请稍后重试';
    if (error.code === 'INVALID_JSON') return '数据服务响应格式异常，请稍后重试';
    if (error.code === 'RATE_LIMITED') {
      var retry = error.detail && error.detail.retryAfterMs;
      return retry ? '请求过于频繁，请在 ' + Math.max(1, Math.ceil(retry / 1000)) + ' 秒后重试' : '请求过于频繁，请稍后重试';
    }
    if (error.code === 'HTTP_ERROR') {
      var payload = error.detail && error.detail.payload;
      var apiCode = payload && (payload.code || payload.errorCode || payload.error_code);
      var known = {
        AUTH_INVALID: '用户名或密码错误',
        UNAUTHENTICATED: '登录状态已失效，请重新登录',
        FORBIDDEN: '当前账号没有权限执行此操作',
        NOT_FOUND: '请求的数据不存在或已被移除',
        CONFLICT: '数据状态已变化，请刷新后重试',
        VALIDATION_ERROR: '提交内容不符合要求，请检查后重试',
        RATE_LIMITED: '操作过于频繁，请稍后重试',
        INTERNAL_ERROR: '数据服务暂时不可用，请稍后重试'
      };
      if (apiCode && known[apiCode]) return known[apiCode];
      var status = error.detail && error.detail.status;
      var serverDetail = payload && (payload.detail || payload.message);
      if (serverDetail) {
        return '请求失败' + (status ? '（' + status + '）' : '') + '：' + serverDetail;
      }
      if (status) {
        if (status === 405) return '请求被拦截（HTTP 405）：请确认反向代理或 WAF 放行 PUT/PATCH/DELETE 方法';
        if (status === 400) return '请求被拒绝（HTTP 400）：安全校验未通过，请刷新页面后重试';
        if (status === 401) return '登录状态已失效，请重新登录（HTTP 401）';
        if (status === 403) return '请求被拒绝（HTTP 403）：权限不足或安全校验未通过';
        if (status === 404) return '请求的资源不存在（HTTP 404）';
        if (status >= 500) return '服务端错误（HTTP ' + status + '），请查看服务日志';
        return '请求失败（HTTP ' + status + '）';
      }
      return '请求失败，请稍后重试';
    }
    return '请求失败，请稍后重试';
  }

  // Keep untrusted log values as text when opened in a spreadsheet.
  function csvCell(value) {
    if (value && typeof value === 'object') {
      try { value = JSON.stringify(value); } catch (e) { value = String(value); }
    }
    var text = String(value == null ? '' : value);
    if (/^(?:\s*[=+\-@]|[\t\r\n])/.test(text)) text = "'" + text;
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  // Use a stable column order and a UTF-8 BOM across all log exports.
  function toCsv(columns, records) {
    var rows = [columns.join(',')];
    records.forEach(function (row) {
      rows.push(columns.map(function (key) { return csvCell(row[key]); }).join(','));
    });
    return '\ufeff' + rows.join('\r\n');
  }

  // Delay revocation until the browser has started reading the file.
  function saveBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }

  window.ScrcpyGateApi = {
    toCsv,
    saveBlob,
    request,
    browserDeviceId,
    configured,
    register: function (actions) { Object.assign(handlers, actions); },
    isConfigured: function (name) { return !!handlers[name] || !!routes()[name]?.path; },
    list: payloadList,
    errorMessage: errorMessage,
    safeDownloadUrl: safeDownloadUrl
  };
})(window, document);
