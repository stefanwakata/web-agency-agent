// Validate an uploaded file by its content, not its name or declared type (ASVS 5.0 V5, OWASP File Upload Cheat Sheet).
import crypto from "node:crypto";

const SIGNATURES = [
  { type: "image/png", ext: "png", test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: "image/jpeg", ext: "jpg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/gif", ext: "gif", test: (b) => /^GIF8[79]a/.test(b.subarray(0, 6).toString("latin1")) },
  { type: "image/webp", ext: "webp", test: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
  { type: "application/pdf", ext: "pdf", test: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
];

export function sniffType(buf) {
  return SIGNATURES.find((s) => s.test(buf)) ?? null;
}

export function validateUpload({ buffer, maxBytes = 5_000_000, allowed = ["image/png", "image/jpeg", "image/webp"] }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, reason: "empty file" };
  if (buffer.length > maxBytes) return { ok: false, reason: `file larger than ${maxBytes} bytes` };
  const head = buffer.subarray(0, 512).toString("latin1").toLowerCase();
  if (/<svg|<html|<script|<!doctype html|<\?php/.test(head)) return { ok: false, reason: "markup or script content is not accepted" };
  const kind = sniffType(buffer);
  if (!kind || !allowed.includes(kind.type)) return { ok: false, reason: `content type ${kind?.type ?? "unknown"} not allowed` };
  // Never reuse the client's file name: it can carry paths ("../../") or a double extension.
  return { ok: true, type: kind.type, storedName: `${crypto.randomUUID()}.${kind.ext}` };
}
