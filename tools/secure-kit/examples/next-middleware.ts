// Next.js (App Router) middleware: a fresh CSP nonce per request plus the header baseline.
// Read the nonce in a Server Component with: (await headers()).get("x-nonce")
// and pass it to <Script nonce={nonce}> and next/script.
import { NextResponse, type NextRequest } from "next/server";
import { securityHeaders } from "../lib/web.mjs";

export function middleware(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  const headers = securityHeaders({ nonce, connectSrc: [process.env.NEXT_PUBLIC_API_ORIGIN ?? ""].filter(Boolean) });
  for (const [k, v] of Object.entries(headers)) response.headers.set(k, v);
  return response;
}

export const config = { runtime: "nodejs", matcher: [{ source: "/((?!_next/static|_next/image|favicon.ico).*)" }] }; // Node runtime: lib/web.mjs uses node:crypto
