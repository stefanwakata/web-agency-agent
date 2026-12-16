// Every line marked ruleid must be reported.
import jwt from "jsonwebtoken";
import { exec, execSync, spawn } from "node:child_process";
export function Comment({ html }) {
  // ruleid: agency-raw-html-from-variable
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}
export async function handler(req, res, db) {
  // ruleid: agency-raw-html-from-variable
  el.innerHTML = req.query.name;
  // ruleid: agency-sql-string-building
  await db.query(`select * from users where email = '${req.body.email}'`);
  // ruleid: agency-sql-string-building
  await db.query("select * from users where id = " + req.query.id);
  // ruleid: agency-shell-with-input
  exec(`convert ${req.query.file} out.png`, () => {});
  // ruleid: agency-shell-with-input
  spawn("git", ["log"], { shell: true });
  // ruleid: agency-fetch-user-url
  const page = await fetch(req.query.url);
  // ruleid: agency-open-redirect
  res.redirect(req.query.next);
  // ruleid: agency-jwt-decode-without-verify
  const user = jwt.decode(req.cookies.token);
  // ruleid: agency-secret-in-client
  const key = process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY;
  // ruleid: agency-weak-random-for-tokens
  const resetToken = Math.random().toString(36);
  // ruleid: agency-cookie-without-flags
  res.cookie("session", user.id, { maxAge: 3600 });
  // ruleid: agency-cors-reflect-origin
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
}

// The same features done safely: nothing here may be reported.
import DOMPurify from "isomorphic-dompurify";
import { jwtVerify } from "jose";
import { execFile } from "node:child_process";
import { safeFetch } from "../lib/safe-fetch.mjs";
import { safeRedirect } from "../lib/web.mjs";
export function SafeComment({ html }) {
  // ok: agency-raw-html-from-variable
  return <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />;
}
export async function safeHandler(req, res, db, key) {
  // ok: agency-raw-html-from-variable
  el.textContent = req.query.name;
  // ok: agency-sql-string-building
  await db.query("select * from users where email = $1", [req.body.email]);
  // ok: agency-shell-with-input
  execFile("convert", [req.query.file, "out.png"], () => {});
  // ok: agency-fetch-user-url
  const page = await safeFetch(req.query.url);
  // ok: agency-open-redirect
  res.redirect(safeRedirect(req.query.next));
  // ok: agency-jwt-decode-without-verify
  const { payload } = await jwtVerify(req.cookies.token, key);
  // ok: agency-secret-in-client
  const pk = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  // ok: agency-weak-random-for-tokens
  const resetToken = crypto.randomUUID();
  // ok: agency-cookie-without-flags
  res.cookie("session", payload.sub, { httpOnly: true, secure: true, sameSite: "lax" });
  // ok: agency-cors-reflect-origin
  res.setHeader("Access-Control-Allow-Origin", "https://client.ca");
}
