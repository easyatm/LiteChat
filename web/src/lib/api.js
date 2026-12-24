// 统一 HTTP 请求封装（携带 CSRF 头与自定义请求标识）

let csrfToken = '';
let onUnauthorizedCallback = null;

export function setCsrfToken(token) {
  csrfToken = token || '';
}

export function setUnauthorizedHandler(fn) {
  onUnauthorizedCallback = fn;
}

function readCookie(name) {
  const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : '';
}

export async function apiRequest(path, { method = 'GET', body = null, isFormData = false } = {}) {
  const headers = {
    'X-LiteChat-Request': '1',
  };
  const upperMethod = method.toUpperCase();
  if (!['GET', 'HEAD'].includes(upperMethod)) {
    const token = csrfToken || readCookie('litechat_csrf');
    if (token) headers['X-CSRF-Token'] = token;
  }

  const options = {
    method: upperMethod,
    credentials: 'same-origin',
    headers,
  };

  if (body !== null) {
    if (isFormData) {
      options.body = body;
    } else {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
  }

  const res = await fetch(path, options);
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : null;

  if (!res.ok) {
    if (res.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/status') {
      if (onUnauthorizedCallback) onUnauthorizedCallback();
    }
    const err = new Error(data?.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}
