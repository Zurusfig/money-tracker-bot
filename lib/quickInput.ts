import { createHash, timingSafeEqual } from "node:crypto";

// Request parsing for /api/quick (iPhone Shortcut)
export function authorized(header: string | null, token: string): boolean {
  const given = Buffer.from((header ?? "").replace(/^Bearer\s+/i, "").trim());
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

export type Input = { text?: string; image?: { data: Buffer; mimeType: string }; hash: string };

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex").slice(0, 20);
// Same text in the same minute = a retry, not a second purchase
const textInput = (t: string): Input | null => {
  const text = t.trim();
  return text ? { text, hash: sha(`${text}|${Math.floor(Date.now() / 60000)}`) } : null;
};
const imageInput = (data: Buffer, mimeType: string): Input | null =>
  data.length ? { image: { data, mimeType: mimeType || "image/jpeg" }, hash: sha(data) } : null; // same photo = same slip

export async function readInput(req: Request): Promise<Input | null> {
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type === "multipart/form-data" || type === "application/x-www-form-urlencoded") {
    const form = await req.formData();
    const file = form.get("image");
    if (file && typeof file !== "string") return imageInput(Buffer.from(await file.arrayBuffer()), file.type);
    const t = form.get("text");
    return typeof t === "string" ? textInput(t) : null;
  }
  if (type === "application/json") {
    const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
    return typeof body?.text === "string" ? textInput(body.text) : null;
  }
  if (type === "text/plain") return textInput(await req.text());
  return imageInput(Buffer.from(await req.arrayBuffer()), type.startsWith("image/") ? type : "image/jpeg");
}
