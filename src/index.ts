export interface Env {
  /** Base URL that requests are forwarded to. Provided only as a Worker secret. */
  ORIGIN?: string;
  /** Optional comma-separated extra terms that must never appear in responses. */
  REDACT_TERMS?: string;
}

/** Public routes and the methods they accept. Anything else never leaves the Worker. */
const ROUTES: Readonly<Record<string, readonly string[]>> = {
  "/api/identify-user": ["POST"],
  "/api/update-user": ["POST"],
  "/api/merge-users": ["POST"],
  "/api/send-event": ["POST"],
  "/api/send-error": ["POST"],
  "/api/send-appsflyer-event": ["POST"],
  "/api/device-check": ["POST"],
  "/api/attribution-config": ["POST"],
};

const HEALTH_PATH = "/api/health";
const MAX_BODY_BYTES = 1024 * 1024;
const TIMEOUT_MS = 25_000;
const REDACTED = "kernel";

/** Request headers that are never forwarded. */
const DROP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  "cookie",
  "forwarded",
  "x-real-ip",
  "true-client-ip",
  "cdn-loop",
]);
const DROP_REQUEST_HEADER_PREFIXES = ["cf-", "x-forwarded-", "proxy-"];

const STATUS_MESSAGES: Readonly<Record<number, string>> = {
  400: "Bad request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not found",
  405: "Method not allowed",
  413: "Payload too large",
  415: "Unsupported media type",
  429: "Too many requests",
  500: "Internal server error",
  502: "Bad gateway",
  503: "Service unavailable",
  504: "Gateway timeout",
};

const RESPONSE_HEADERS: HeadersInit = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function json(status: number, body: unknown, extra?: HeadersInit): Response {
  const headers = new Headers(RESPONSE_HEADERS);
  if (extra) new Headers(extra).forEach((v, k) => headers.set(k, v));
  return new Response(JSON.stringify(body), { status, headers });
}

function fail(status: number, extra?: HeadersInit): Response {
  return json(status, { success: false, error: STATUS_MESSAGES[status] ?? "Error" }, extra);
}

function normalizePath(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.replace(/\/+$/, "") : pathname;
}

function parseOrigin(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url;
  } catch {
    return null;
  }
}

/** Terms derived from the origin (full host and its main label) plus any configured extras. */
function redactionTerms(origin: URL, extra: string | undefined): string[] {
  const host = origin.hostname.toLowerCase();
  const labels = host.split(".");
  const terms = new Set<string>([host]);
  if (labels.length >= 2) terms.add(labels[labels.length - 2]);
  for (const t of (extra ?? "").split(",")) {
    const term = t.trim().toLowerCase();
    if (term.length >= 3) terms.add(term);
  }
  return [...terms].filter((t) => t.length >= 3).sort((a, b) => b.length - a.length);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redact(text: string, terms: string[]): string {
  if (terms.length === 0) return text;
  const pattern = new RegExp(terms.map(escapeRegExp).join("|"), "gi");
  return text.replace(pattern, REDACTED);
}

function forwardHeaders(incoming: Headers): Headers {
  const out = new Headers();
  incoming.forEach((value, key) => {
    const k = key.toLowerCase();
    if (DROP_REQUEST_HEADERS.has(k)) return;
    if (DROP_REQUEST_HEADER_PREFIXES.some((p) => k.startsWith(p))) return;
    out.set(k, value);
  });
  return out;
}

async function readBody(request: Request): Promise<ArrayBuffer | null | "too_large"> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return "too_large";
  const buf = await request.arrayBuffer();
  return buf.byteLength > MAX_BODY_BYTES ? "too_large" : buf;
}

function isJson(contentType: string | null): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0].trim().toLowerCase();
  return mime === "application/json" || mime.endsWith("+json");
}

async function relay(upstream: Response, terms: string[]): Promise<Response> {
  const status = upstream.status;

  if (status >= 300 && status < 400) {
    await upstream.body?.cancel();
    return fail(502);
  }

  if (status >= 500) {
    await upstream.body?.cancel();
    return fail(status === 503 || status === 504 ? status : 500);
  }

  if (!isJson(upstream.headers.get("content-type"))) {
    await upstream.body?.cancel();
    return fail(status >= 400 ? (STATUS_MESSAGES[status] ? status : 400) : 502);
  }

  const text = await upstream.text();
  try {
    JSON.parse(text);
  } catch {
    return fail(status >= 400 ? (STATUS_MESSAGES[status] ? status : 400) : 502);
  }

  return new Response(redact(text, terms), { status, headers: RESPONSE_HEADERS });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = normalizePath(url.pathname);
    const method = request.method.toUpperCase();

    if (path === HEALTH_PATH) {
      if (method !== "GET" && method !== "HEAD") return fail(405, { allow: "GET, HEAD" });
      return json(200, { status: "healthy", timestamp: new Date().toISOString() });
    }

    const allowed = ROUTES[path];
    if (!allowed) return fail(404);
    if (!allowed.includes(method)) return fail(405, { allow: allowed.join(", ") });

    const origin = parseOrigin(env.ORIGIN);
    if (!origin) {
      console.error("proxy: origin is not configured");
      return fail(503);
    }

    const body = await readBody(request);
    if (body === "too_large") return fail(413);

    const target = new URL(origin.toString());
    target.pathname = `${origin.pathname.replace(/\/+$/, "")}${path}`;
    target.search = url.search;

    let upstream: Response;
    try {
      upstream = await fetch(target.toString(), {
        method,
        headers: forwardHeaders(request.headers),
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      console.error(`proxy: upstream request failed (${timedOut ? "timeout" : "network"})`);
      return fail(timedOut ? 504 : 502);
    }

    try {
      return await relay(upstream, redactionTerms(origin, env.REDACT_TERMS));
    } catch {
      console.error("proxy: failed to relay response");
      return fail(502);
    }
  },
} satisfies ExportedHandler<Env>;
