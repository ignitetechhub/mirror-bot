import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

export const config = { matcher: ["/admin/:path*", "/api/admin/:path*"] };

// Next.js 16 renamed middleware to proxy. Protects /admin with basic auth;
// replace with real auth (e.g. NextAuth) for production.
export function proxy(req: NextRequest) {
  const apiKey = req.headers.get("x-api-key");
  const validKey = process.env.API_KEY;
  if (apiKey && apiKey === validKey) {
    return NextResponse.next();
  }
  return new NextResponse("Auth required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="admin"' },
  });
}
