/**
 * Server-only bridge to the backend API. The web app owns no bot, DB, wallet keys
 * or trading logic — it only renders UI and forwards admin calls here, injecting
 * authentication credentials (API_KEY or Basic auth) so they never reach the browser.
 *
 * Required env (Vercel, server-side):
 * - BACKEND_URL (falls back to NEXT_PUBLIC_API_URL if unset)
 * - API_KEY (recommended) and/or ADMIN_USER + ADMIN_PASSWORD
 */

export function getBackendUrl(): string {
  let url = (process.env.BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || "").trim().replace(/\/+$/, "");
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) {
    const isLocal =
      url.startsWith("localhost") ||
      url.startsWith("127.0.0.1") ||
      url.startsWith("0.0.0.0") ||
      url.startsWith("[::1]");
    url = (isLocal ? "http://" : "https://") + url;
  }
  return url;
}

export function isBackendConfigured(): boolean {
  const base = getBackendUrl();
  return (
    base.length > 0 &&
    (Boolean(process.env.API_KEY) ||
      (Boolean(process.env.ADMIN_USER) && Boolean(process.env.ADMIN_PASSWORD)))
  );
}

export const backendConfigured = isBackendConfigured();

function authHeader(): string {
  const user = process.env.ADMIN_USER ?? "";
  const pass = process.env.ADMIN_PASSWORD ?? "";
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

export async function backendFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const base = getBackendUrl();
  if (!base) throw new Error("BACKEND_URL is not set");

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init.headers as Record<string, string> | undefined),
  };

  const apiKey = process.env.API_KEY;
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }

  const user = process.env.ADMIN_USER;
  const pass = process.env.ADMIN_PASSWORD;
  if (user && pass) {
    headers["authorization"] = authHeader();
  } else if (apiKey && !headers["authorization"]) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }

  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return fetch(`${base}${cleanPath}`, {
    ...init,
    headers,
    cache: "no-store",
  });
}

/** Forward an incoming Next route request to the backend, preserving method/body/query. */
export async function proxyToBackend(req: Request, path: string): Promise<Response> {
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
  const res = await backendFetch(path, { method: req.method, body });
  const text = await res.text();
  return new Response(text, {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
  });
}
