import { fmt } from "./bot";
import { get, type SheetsApi } from "./sheets";
import { BUDGET, ensureBotTabs, readAccounts, readBudgetTab, readLog } from "./state";
import { bkkToday, bkkWeekday, daysInMonth, isoDate, quarterTabName, sameDay } from "./time";
import { readUsable, recentDailySpend, runwayText, type BalanceLine } from "./usable";
import { accuracyOf, ago, daysApart, pct } from "./accuracy";
import { STALE_DAYS, buildReport, driftLine, monthLine } from "./accuracyReport";
import { allRows, readQuarter, type ParsedRow } from "./workbook";

export const NEAR_BUDGET = 0.9;

export function spent(rows: ParsedRow[]): number {
  // Net expense: refunds (positive Expense rows) reduce it
  let s = 0;
  for (const r of rows) if (r.type === "Expense") for (const v of Object.values(r.amounts)) s -= v ?? 0;
  return Math.round(s * 100) / 100;
}

function rowLine(r: ParsedRow): string {
  const [acct, amt] = (Object.entries(r.amounts)[0] ?? ["?", 0]) as [string, number];
  return `${isoDate(r.date)} ${amt > 0 ? "+" : ""}${amt} ${acct}${r.description ? ` "${r.description}"` : ""} (row ${r.row})`;
}

// category -> monthly target, from _Budget (or the Budget tab before _Budget exists)
export async function readBudget(api: SheetsApi): Promise<Map<string, number>> {
  const tabs = await api.listTabs();
  if (tabs.some((t) => t.title === BUDGET)) {
    const out = new Map<string, number>();
    for (const [cat, { target }] of await readBudgetTab(api)) if (target > 0) out.set(cat, target);
    return out;
  }
  const rows = tabs.some((t) => t.title === "Budget") ? await get(api, "Budget!B6:C25") : [];
  const out = new Map<string, number>();
  for (const [name, target] of rows) {
    const cat = String(name ?? "").trim();
    const t = typeof target === "number" ? target : Number(target);
    if (cat && t > 0) out.set(cat, t);
  }
  return out;
}

export async function buildDigest(api: SheetsApi, nowDate: Date = new Date()): Promise<string> {
  const today = bkkToday(nowDate);
  const tab = quarterTabName(today);
  await ensureBotTabs(api);
  const tabs = await api.listTabs();
  const hasTab = tabs.some((t) => t.title === tab);
  const acc = await readAccounts(api);
  const rows = hasTab ? allRows(await readQuarter(api, tab, acc)) : [];
  const logRows = tabs.some((t) => t.title === "_BotLog") ? await readLog(api) : [];
  const out: string[] = [`**Money digest ${isoDate(today)}**`];

  // Today
  const todays = rows.filter((r) => sameDay(r.date, today));
  const noSpendDates = new Set(logRows.filter((l) => l.kind === "nospend").map((l) => l.detail || l.date));
  const noSpendToday = noSpendDates.has(isoDate(today));
  if (todays.length === 0 && !noSpendToday) {
    out.push("❗ No entries today and no `0` sent. Log what you spent, or send `0` if nothing.");
  } else if (todays.length === 0) {
    out.push("No-spend day ✓");
  } else {
    out.push(`Today: ${todays.length} ${todays.length === 1 ? "entry" : "entries"}, spent ${fmt(spent(todays))}`);
  }

  // Budget (monthly targets vs month-to-date)
  const monthRows = rows.filter((r) => r.date.y === today.y && r.date.m === today.m);
  const budget = await readBudget(api);
  const flags: string[] = [];
  for (const [cat, t] of budget) {
    const s = spent(monthRows.filter((r) => r.category === cat));
    const pct = s / t;
    if (pct >= NEAR_BUDGET) flags.push(`${pct >= 1 ? "🔴 over" : "🟡 near"} ${cat}: ${fmt(s)} / ${fmt(t)} (${Math.round(pct * 100)}%)`);
  }
  if (flags.length) out.push("**Budget this month**", ...flags);

  // Review
  const liveIds = new Set(rows.map((r) => r.id).filter(Boolean));
  const edited = new Set(logRows.filter((l) => l.kind === "edit").map((l) => l.id));
  const lowConf = new Map(
    logRows.filter((l) => l.kind === "lowconf" && l.detail !== "category" && liveIds.has(l.id) && !edited.has(l.id)).map((l) => [l.id, l.detail]),
  );
  const review = rows
    .filter((r) => (r.type === "Expense" && !r.category) || lowConf.has(r.id))
    .sort((a, b) => isoDate(b.date).localeCompare(isoDate(a.date)) || b.row - a.row);
  if (review.length) {
    out.push(`**Needs review (${review.length})**`);
    for (const r of review.slice(0, 10)) out.push(`- ${rowLine(r)}${lowConf.has(r.id) ? `: ${lowConf.get(r.id)}` : r.category ? "" : ": no category"}`);
    if (review.length > 10) out.push(`- ...and ${review.length - 10} more in ${tab}`);
  }

  // Sunday balance check
  if (bkkWeekday(nowDate) === 0 && hasTab) {
    const u = await readUsable(api, tab, acc);
    const perDay = await recentDailySpend(api, acc, today);
    const fmtLine = (l: BalanceLine) => `- ${l.name} (${l.code}): ${l.value < 0 ? "-" : ""}${fmt(l.value)}${l.value < 0 ? " ⚠️" : ""}`;
    out.push("**Weekly balance check**", `💳 Usable: **${u.usable < 0 ? "-" : ""}${fmt(u.usable)}** (${runwayText(u.usable, perDay)})`);
    out.push(...u.lines.filter((l) => l.usable).map(fmtLine));
    const other = u.lines.filter((l) => !l.usable);
    if (other.length) out.push("🔒 Not usable", ...other.map(fmtLine));
    out.push(`Total, all accounts: ${u.total < 0 ? "-" : ""}${fmt(u.total)}`);
    const r = await buildReport(api, acc, today);
    const stale = r.usableAccounts.filter((a) => {
      const d = r.last.get(a) ?? null;
      return !d || daysApart(d, r.today) > STALE_DAYS;
    });
    out.push(`📏 Captured this month: ${pct(r.month.captured)} (${monthLine(r)})`);
    if (stale.length) out.push(`Not checked in ${STALE_DAYS}+ days: ${stale.map((a) => `${a} (${ago(r.last.get(a) ?? null, r.today)})`).join(", ")}`);
    const dl = driftLine(r);
    if (dl) out.push(dl);
    out.push(`Off? Send \`bal <code> <real amount>\`, e.g. \`bal ${acc.default.code} 3200\``);
  }

  // Monthly summary on the last day of the month
  if (today.d === daysInMonth(today.y, today.m)) {
    const prefix = isoDate(today).slice(0, 7);
    const days = new Set(monthRows.map((r) => isoDate(r.date)));
    for (const d of noSpendDates) if (d.startsWith(prefix)) days.add(d);
    const recal = accuracyOf(monthRows.map((r) => ({ date: isoDate(r.date), type: r.type, category: r.category, description: r.description, amounts: r.amounts as Record<string, number>, tab, row: r.row })), `${prefix}-01`, `${prefix}-31`);
    const blank = monthRows.filter((r) => r.type === "Expense" && !r.category).length;
    out.push(
      "**Month summary**",
      `- Days with an entry or \`0\`: ${days.size} / ${today.d}`,
      `- Recalibrated: ${fmt(recal.unlogged)} found missing${recal.extra > 0 ? `, ${fmt(recal.extra)} extra` : ""} (not counted as spending)`,
      `- Expense rows without a category: ${blank}`,
    );
    const r = await buildReport(api, acc, today);
    const prevM = r.months[r.months.length - 2];
    out.push(
      `- 📏 Logging accuracy: ${pct(r.month.captured)} captured, ${fmt(r.month.unlogged)} unlogged` +
        (prevM && prevM.captured !== null ? ` (last month ${pct(prevM.captured)})` : ""),
    );
  }
  return out.join("\n");
}
