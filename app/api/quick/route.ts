import { handleQuick } from "@/lib/bot";
import { config } from "@/lib/config";
import { realDeps } from "@/lib/deps";
import { authorized, readInput } from "@/lib/quickInput";

export const runtime = "nodejs";
export const maxDuration = 60;

// iPhone Shortcut endpoint: log without opening LINE.
// Auth: Authorization: Bearer <QUICK_TOKEN>
// Body: an image (raw, or form field "image"), or text (JSON {"text"}, form field "text", or text/plain)
// ?quiet=1: empty reply when nothing new happened (duplicate slip, not a slip), so the Shortcut shows no notification
export async function POST(req: Request) {
  const token = config.quickToken;
  if (!token) return new Response("not enabled", { status: 404 });
  if (!authorized(req.headers.get("authorization"), token)) return new Response("unauthorized", { status: 401 });

  const input = await readInput(req);
  if (!input) return reply("Send a slip image or text like 65 lunch.");
  const url = new URL(req.url);
  const id = url.searchParams.get("id")?.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || input.hash;
  const r = await handleQuick(realDeps(), { ...input, id });
  return reply(r.quiet && url.searchParams.get("quiet") === "1" ? "" : r.reply);
}

function reply(body: string) {
  return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
}
