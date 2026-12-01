import { beforeEach, describe, expect, it } from "vitest";
import { handleEvent, handleQuick, resetSetupCache } from "@/lib/bot";
import { POST } from "@/app/api/quick/route";
import { OWNER, fixture, imageEvent, lastText, makeDeps, slip } from "./helpers";

const Q4 = "2026 Q4";
const row = (s: ReturnType<typeof fixture>, r: number) => Array.from({ length: 15 }, (_, c) => s.getCell(Q4, r, c));
const img = { data: Buffer.from("img"), mimeType: "image/jpeg" };

beforeEach(() => resetSetupCache());

function setup() {
  const sheets = fixture();
  return { sheets, ...makeDeps(sheets) };
}

describe("quick (iPhone Shortcut)", () => {
  it("logs text like LINE, dedupes by id, no buttons", async () => {
    const { sheets, deps, ai } = setup();
    ai.categorize.mockResolvedValueOnce({ category: "Food & Drinks", confidence: 0.92 });
    const r = await handleQuick(deps, { text: "65 lunch", id: "a1" });
    expect(r).toEqual({ reply: "✓ 65 Food & Drinks · K-Bank · lunch", quiet: false });
    expect(row(sheets, 46).slice(1, 5)).toEqual(["Expense", "Food & Drinks", "lunch", -65]);
    expect(sheets.getCell(Q4, 46, 14)).toBe("Qa1");
    expect((await handleQuick(deps, { text: "65 lunch", id: "a1" })).quiet).toBe(true);
  });

  it("no category: points to the digest instead of buttons", async () => {
    const { deps } = setup();
    const r = await handleQuick(deps, { text: "99 thing", id: "b1" });
    expect(r.reply).toBe("✓ 99 (no category) · K-Bank · thing\nNo category yet (it'll be in tonight's digest).");
  });

  it("slip memo sets description and category; #tag forces one", async () => {
    const { sheets, deps, ai } = setup();
    ai.readSlip.mockResolvedValueOnce(slip({ memo: "team dinner #Food_&_Drinks", category: "Shopping", transaction_ref: "REFMEMO01" }));
    const r = await handleQuick(deps, { image: img, id: "c1" });
    expect(r.reply).toBe("✓ 250 Food & Drinks · K-Bank · team dinner");
    expect(sheets.getCell(Q4, 46, 14)).toBe("SREFMEMO01");

    // learned: the same memo without a tag now hits _Rules
    ai.readSlip.mockResolvedValueOnce(slip({ memo: "team dinner", category: "Shopping", transaction_ref: "REFMEMO02" }));
    expect((await handleQuick(deps, { image: img, id: "c2" })).reply).toBe("✓ 250 Food & Drinks · K-Bank · team dinner");
  });

  it("memo works for slips sent in LINE too", async () => {
    const { sheets, deps, ai, replies } = setup();
    ai.readSlip.mockResolvedValueOnce(slip({ memo: "#Shopping", recipient_name: "Some Shop", transaction_ref: "REFLINE01" }));
    await handleEvent(deps, imageEvent(), OWNER);
    expect(lastText(replies)).toBe("✓ 250 Shopping · K-Bank · Some Shop");
    expect(sheets.getCell(Q4, 46, 2)).toBe("Shopping");
  });

  it("same slip again and non-slips are quiet; an unsure amount is not written", async () => {
    const { sheets, deps, ai } = setup();
    await handleQuick(deps, { image: img, id: "d1" });
    expect(await handleQuick(deps, { image: img, id: "d1" })).toEqual({ quiet: true, reply: "Already sent." }); // same photo: no Gemini call
    expect(ai.readSlip).toHaveBeenCalledTimes(1);
    expect(await handleQuick(deps, { image: img, id: "d1b" })).toMatchObject({ quiet: true, reply: expect.stringMatching(/^Already logged/) }); // same slip, other photo
    ai.readSlip.mockResolvedValueOnce(slip({ is_slip: false }));
    expect((await handleQuick(deps, { image: img, id: "d2" })).quiet).toBe(true);
    ai.readSlip.mockResolvedValueOnce(slip({ amount: [250, 0.5], transaction_ref: "REFUNSURE" }));
    const r = await handleQuick(deps, { image: img, id: "d3" });
    expect(r.reply).toBe("Not sure the amount is 250 (to Some Shop). Nothing logged: send the slip in LINE to confirm.");
    expect(sheets.getCell(Q4, 47, 0)).toBeNull();
  });
});

describe("POST /api/quick auth", () => {
  const req = (auth?: string) => new Request("https://x/api/quick", { method: "POST", headers: auth ? { authorization: auth } : {}, body: "65 lunch" });

  it("is off without QUICK_TOKEN and rejects a wrong token", async () => {
    delete process.env.QUICK_TOKEN;
    expect((await POST(req("Bearer x"))).status).toBe(404);
    process.env.QUICK_TOKEN = "secret-token";
    expect((await POST(req())).status).toBe(401);
    expect((await POST(req("Bearer wrong-token"))).status).toBe(401);
    delete process.env.QUICK_TOKEN;
  });
});

describe("quick request parsing", () => {
  it("reads a form image, form/JSON/plain text, and a raw image", async () => {
    const { readInput } = await import("@/lib/quickInput");
    const form = new FormData();
    form.append("image", new Blob([Buffer.from("png-bytes")], { type: "image/png" }), "slip.png");
    const a = await readInput(new Request("https://x", { method: "POST", body: form }));
    expect(a?.image?.mimeType).toBe("image/png");
    expect(a?.image?.data.toString()).toBe("png-bytes");

    const raw = await readInput(new Request("https://x", { method: "POST", body: Buffer.from("png-bytes"), headers: { "content-type": "image/png" } }));
    expect(raw?.hash).toBe(a?.hash); // same photo, same id

    const json = await readInput(new Request("https://x", { method: "POST", body: JSON.stringify({ text: " 65 lunch " }), headers: { "content-type": "application/json" } }));
    expect(json?.text).toBe("65 lunch");
    const plain = await readInput(new Request("https://x", { method: "POST", body: "65 lunch", headers: { "content-type": "text/plain" } }));
    expect(plain?.text).toBe("65 lunch");
    const t = new FormData();
    t.append("text", "bal r 33");
    expect((await readInput(new Request("https://x", { method: "POST", body: t })))?.text).toBe("bal r 33");
  });
});
