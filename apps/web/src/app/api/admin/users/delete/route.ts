import { proxyToBackend } from "@/lib/backend";

// Thin BFF: browser → same-origin → backend /admin/users/delete (Basic auth injected).
export async function POST(req: Request) {
  return proxyToBackend(req, "/admin/users/delete");
}
