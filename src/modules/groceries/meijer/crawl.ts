/**
 * Meijer catalog crawl: walks department "view all" pages (52 products each)
 * and saves every product with its price, sale price and stock.
 *
 * - Same pacing + stop-at-first-interruption rules as every scraper (engine.visit).
 * - Progress is saved after every page (DATA_DIR/scraper/meijer-crawl.json), so a
 *   crawl spread over several nights resumes exactly where it stopped.
 * - Self-check: if page N returns the same products as the previous page, Meijer
 *   ignored the page number; the department is stopped instead of saving duplicates.
 * - Crawls never remove items (removal rule); nutrition/ingredients come later
 *   from product pages ("Fill nutrition & ingredients").
 */
import fs from "node:fs";
import path from "node:path";
import { config } from "../../../config.js";
import { saveItems } from "../../../core/items.js";
import { startJob, type JobContext } from "../../../core/jobs.js";
import { closeExtensionSession, visit } from "../../../scraper/engine.js";
import { kickWorker } from "../../../scraper/grocery-worker.js";
import { CooldownError } from "../../../scraper/pacer.js";
import { InterruptionError } from "../../../scraper/types.js";
import { parseMeijerListing } from "./listing.js";
import { meijerWeb } from "./web.js";

export interface Department { path: string; label: string }
interface DeptProgress {
  nextPage: number;
  pagesDone: number;
  totalCount?: number;
  pageSize?: number;
  items: number;
  done: boolean;
  note?: string;
  lastPageUpcs?: string[];
}
interface CrawlState {
  departments: Department[];
  round: number;
  roundStartedAt?: string;
  progress: Record<string, DeptProgress>;
}

export const DEFAULT_DEPARTMENTS: Department[] = [
  { path: "/shopping/departments/grocery", label: "Grocery" },
  { path: "/shopping/departments/fresh", label: "Fresh" },
  { path: "/shopping/departments/household-essentials", label: "Household Essentials" },
  { path: "/shopping/departments/beauty-personal-care", label: "Beauty & Personal Care" },
  { path: "/shopping/departments/electronics", label: "Electronics" },
];

const file = () => path.join(config.dataDir, "scraper", "meijer-crawl.json");
function load(): CrawlState {
  try { return JSON.parse(fs.readFileSync(file(), "utf8")); }
  catch { return { departments: DEFAULT_DEPARTMENTS, round: 1, progress: {} }; }
}
function save(s: CrawlState) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify(s, null, 1));
  fs.renameSync(`${file()}.tmp`, file());
}
const prog = (s: CrawlState, d: Department) => (s.progress[d.path] ??= { nextPage: 1, pagesDone: 0, items: 0, done: false });

export function crawlStatus() {
  const s = load();
  const depts = s.departments.map((d) => {
    const p = s.progress[d.path] ?? { nextPage: 1, pagesDone: 0, items: 0, done: false };
    const totalPages = p.totalCount && p.pageSize ? Math.ceil(p.totalCount / p.pageSize) : undefined;
    return { ...d, ...p, lastPageUpcs: undefined, totalPages };
  });
  const pagesLeft = depts.reduce((n, d) => n + (d.done ? 0 : d.totalPages ? Math.max(0, d.totalPages - d.pagesDone) : 0), 0);
  return {
    round: s.round,
    roundStartedAt: s.roundStartedAt,
    complete: depts.length > 0 && depts.every((d) => d.done),
    departments: depts,
    pagesLeftKnown: pagesLeft,
    unknownDepartments: depts.filter((d) => !d.done && !d.totalPages).length,
  };
}

export function setDepartments(input: string[]) {
  const s = load();
  const depts: Department[] = [];
  for (const raw of input) {
    const line = raw.trim();
    if (!line) continue;
    let p: string;
    try { p = new URL(line, "https://www.meijer.com").pathname.replace(/\/$/, ""); } catch { continue; }
    if (!p.startsWith("/shopping/departments/")) {
      throw Object.assign(new Error(`Not a Meijer department page: ${line}`), { statusCode: 400 });
    }
    const label = p.split("/").pop()!.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    if (!depts.some((d) => d.path === p)) depts.push({ path: p, label });
  }
  if (!depts.length) throw Object.assign(new Error("Add at least one department URL"), { statusCode: 400 });
  s.departments = depts;
  save(s);
  return crawlStatus();
}

/** Start a fresh round (e.g. the weekly price pass): every department from page 1. */
export function resetCrawl() {
  const s = load();
  s.progress = {};
  s.round += 1;
  s.roundStartedAt = undefined;
  save(s);
  return crawlStatus();
}

export function startMeijerCrawl(maxPages: number) {
  const ext = meijerWeb;
  const limit = Math.max(1, Math.min(Math.round(maxPages) || 50, 5000));
  return startJob(`groceries/${ext.id}`, "crawl", async (ctx) => {
    const s = load();
    if (crawlStatus().complete) {
      // previous round finished: begin the next one automatically
      s.progress = {};
      s.round += 1;
      s.roundStartedAt = undefined;
    }
    s.roundStartedAt ??= new Date().toISOString();
    save(s);
    const want = ext.priceStore?.();
    // progress bar total: pages left (known sizes + 1 per unsized department), capped by this run's limit
    const estimate = (done: number) => {
      const st = crawlStatus();
      return done + Math.min(limit - done, Math.max(0, st.pagesLeftKnown + st.unknownDepartments));
    };
    ctx.setTotal(estimate(0));
    ctx.log(`Round ${s.round}: up to ${limit} pages this run, ${s.departments.length} departments`);
    let pages = 0;
    try {
      for (const d of s.departments) {
        const p = prog(s, d);
        while (!p.done && pages < limit && !ctx.cancelled) {
          const url = `https://www.meijer.com${d.path}${p.nextPage > 1 ? `?page=${p.nextPage}` : ""}`;
          let waited = false;
          let listing: ReturnType<typeof parseMeijerListing> | undefined;
          try {
            await visit(ext, url, {
              label: `${d.label}-p${p.nextPage}`,
              cancelled: () => ctx.cancelled,
              onWait: (ms, why) => {
                if (!waited && ms > 5000) { ctx.log(`Next page in ${Math.round(ms / 1000)} s (${why === "hourly" ? "hourly limit" : "random gap"})`); waited = true; }
              },
              extract: (page) => {
                listing = parseMeijerListing(page.html);
                // no search data on a 200 page = not a normal listing: the engine treats it as an interruption
                return { isProductPage: listing.found };
              },
            });
          } catch (e) {
            if (e instanceof InterruptionError || e instanceof CooldownError) {
              save(s);
              throw Object.assign(new Error(`${e.message}. Progress saved: ${d.label} resumes at page ${p.nextPage}.`), { statusCode: 429 });
            }
            throw e;
          }
          pages++;
          ctx.tick();
          const l = listing!;
          p.totalCount = l.totalCount ?? p.totalCount;
          p.pageSize = l.pageSize ?? p.pageSize;
          const upcs = l.items.map((i) => i.upc!);

          // Self-check: same products as the previous page => page number ignored.
          if (p.nextPage > 1 && p.lastPageUpcs?.length && upcs.slice(0, 5).join() === p.lastPageUpcs.slice(0, 5).join()) {
            p.done = true;
            p.note = `Stopped: page ${p.nextPage} returned the same products as page ${p.nextPage - 1} (Meijer ignored the page number)`;
            ctx.log(`${d.label}: ${p.note}`);
            ctx.stat("pageIgnored");
            save(s);
            break;
          }

          // Prices only from the configured store (if one is set)
          const priceOk = !want || !l.storeId || l.storeId === want;
          const toSave = l.items.map((i) => priceOk ? i : { ...i, price: undefined, promoPrice: undefined, locationId: undefined });
          if (!priceOk) ctx.log(`${d.label} p${p.nextPage}: priced for store ${l.storeId}, not ${want}: saved without prices`);
          const r = await saveItems(toSave);
          ctx.stat("pages");
          ctx.stat("new", r.inserted);
          ctx.stat("updated", r.updated);
          ctx.stat("pricePoints", r.pricePoints);
          p.items += l.items.length;
          p.pagesDone++;
          p.lastPageUpcs = upcs.slice(0, 5);

          const reachedEnd = !l.items.length || l.hasNextPage === false
            || (p.totalCount !== undefined && p.pageSize !== undefined && p.nextPage * p.pageSize >= p.totalCount);
          if (p.nextPage === 1 || p.nextPage % 10 === 0 || reachedEnd) {
            const tp = p.totalCount && p.pageSize ? Math.ceil(p.totalCount / p.pageSize) : "?";
            ctx.log(`${d.label}: page ${p.nextPage}/${tp} · ${l.items.length} products (${r.inserted} new)`);
          }
          if (reachedEnd) {
            p.done = true;
            p.note = `Done: ${p.items} products in ${p.pagesDone} pages`;
          } else {
            p.nextPage++;
          }
          save(s);
          ctx.setTotal(estimate(pages));
        }
        if (pages >= limit || ctx.cancelled) break;
      }
    } finally {
      await closeExtensionSession(ext);
      // queued manual/fill items waited for the crawl: start them now
      setTimeout(() => kickWorker(ext), 1000);
    }
    const st = crawlStatus();
    if (ctx.cancelled) return `Cancelled after ${pages} pages (progress saved)`;
    if (st.complete) return `Round ${st.round} complete: all departments crawled`;
    return `Paused after ${pages} pages (batch limit). Run again to continue.`;
  });
}
