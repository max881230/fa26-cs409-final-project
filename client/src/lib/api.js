export async function api(path, method = 'GET', body, signal) {
  const response = await fetch('/api' + path, {
    method, signal,
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload.detail;
    const message = typeof detail === 'string' ? detail : detail?.message || detail?.[0]?.msg;
    const error = new Error(message || 'The workspace request failed.');
    error.status = response.status;
    throw error;
  }
  return payload;
}
