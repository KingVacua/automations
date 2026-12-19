// Test helper. Replaces fetch with a small, deterministic fake. No real network.
export function makeResponse(spec = {}) {
  if (spec.timeout) {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }
  if (spec.networkError) throw new TypeError(spec.networkError);
  let body = "";
  if (spec.repeat) body = String(spec.repeat.char ?? "x").repeat(spec.repeat.count);
  else if (spec.json !== undefined) body = JSON.stringify(spec.json);
  else if (spec.body !== undefined) body = String(spec.body);
  const status = spec.status ?? 200;
  const statusText = String(spec.statusText || "").replace(/[\r\n]+/g, " ");
  const headers = new Headers(spec.headers || {});
  if (status === 204 || status === 304) {
    return new Response(null, { status, statusText, headers });
  }
  return new Response(body, { status, statusText, headers });
}

export function createFetch(scenario = {}) {
  const routes = (scenario.routes || []).map((route) => ({
    ...route,
    next: 0,
    hits: 0,
  }));
  const calls = [];

  async function fetchMock(input, options = {}) {
    const url = typeof input === "string" ? input : input.url;
    const method = (options.method || "GET").toUpperCase();
    calls.push({
      url,
      method,
      body: options.body ?? null,
      authorization: options.headers?.authorization || null,
    });
    const route = routes.find((item) => {
      const routeMethod = (item.method || "GET").toUpperCase();
      if (routeMethod !== method) return false;
      if (item.regex) return new RegExp(item.regex).test(url);
      return item.prefix ? url.startsWith(item.url) : url === item.url;
    });
    if (!route) {
      throw new TypeError(`Unexpected fetch: ${method} ${url}`);
    }
    route.hits += 1;
    let spec;
    if (Array.isArray(route.responses)) {
      spec = route.responses[Math.min(route.next, route.responses.length - 1)];
      route.next += 1;
    } else {
      spec = route.response || {};
    }
    return makeResponse(spec);
  }

  return { fetch: fetchMock, calls, routes };
}
