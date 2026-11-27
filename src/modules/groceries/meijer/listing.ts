/**
 * Meijer department / category listing pages ("view all" + Load More).
 *
 * The page embeds React Query's cached search request:
 *   {"dehydratedAt":…, "state":{"data":{"pages":[ProductsResult…]}}, "queryKey":["getProductSearchInfinite", "GroupId", <group>, <storeId>, …, <pageSize>, …]}
 * Each ProductsResult has resultCounts.totalCount, itemConnection.items
 * (listing records with prices) and pageInfo.hasNextPage.
 */
import type { ProductDetails } from "../../../core/types.js";
import { clean } from "../../../scraper/extract.js";
import { decodeNextFlight, objectsStartingWith } from "../../../scraper/nextdata.js";

interface ListingItem {
  upc?: string;
  productId?: string;
  productName?: string;
  isSponsored?: boolean;
  isPriceByWeight?: boolean;
  isBusinessActive?: boolean;
  storeSpecificProductDetails?: {
    productStore?: {
      basePrice?: number; customerPrice?: number; clearancePrice?: number | null; isOnSale?: boolean;
      priceEndDate?: string; savingsDescription?: string | null; isPriceDisplayable?: boolean;
    };
    productStoreInventory?: { stockStatus?: string };
  };
  thumbnailImage?: { url?: string };
  productMedia?: { url?: string; isDefault?: boolean }[];
}
interface ProductsResult {
  resultCounts?: { totalCount?: number };
  itemConnection?: { items?: ListingItem[]; totalCount?: number; pageInfo?: { hasNextPage?: boolean } };
  groupFilterOptions?: { displayName?: string; groupId?: string; count?: number; children?: { displayName?: string; groupId?: string; count?: number }[] }[];
}
interface CachedQuery { queryKey: unknown[]; state: { data?: { pages?: ProductsResult[] } } }

export interface MeijerListing {
  found: boolean;          // the search data was on the page
  storeId?: string;
  pageSize?: number;
  totalCount?: number;
  hasNextPage?: boolean;
  group?: string;          // category id, e.g. L1-865 (Grocery)
  items: ProductDetails[];
  sponsored: number;
}

const biggestImage = (i: ListingItem) => {
  const media = (i.productMedia ?? []).filter((m) => m.url && m.isDefault !== false);
  const big = media.find((m) => /_1500\./.test(m.url!)) ?? media.find((m) => /_1200\./.test(m.url!)) ?? media[media.length - 1];
  return big?.url ?? i.thumbnailImage?.url;
};

export function parseMeijerListing(html: string): MeijerListing {
  const flight = decodeNextFlight(html);
  const queries = objectsStartingWith<CachedQuery>(
    flight, '{"dehydratedAt"',
    (o) => Array.isArray((o as unknown as CachedQuery).queryKey) && (o as unknown as CachedQuery).queryKey[0] === "getProductSearchInfinite",
    5,
  );
  const q = queries[0];
  if (!q?.state?.data?.pages?.length) return { found: false, items: [], sponsored: 0 };

  const key = q.queryKey;
  const storeId = typeof key[3] === "string" || typeof key[3] === "number" ? String(key[3]) : undefined;
  const pageSize = typeof key[6] === "number" ? key[6] : undefined;
  const pages = q.state.data.pages;
  const first = pages[0];

  // product page URLs (with their slugs) from the listing's links
  const urlByUpc = new Map<string, string>();
  for (const m of html.matchAll(/href="(?:https:\/\/www\.meijer\.com)?(\/shopping\/product\/[^"?#]+\/(\d+))"/g)) {
    if (!urlByUpc.has(m[2])) urlByUpc.set(m[2], `https://www.meijer.com${m[1]}`);
  }

  const now = new Date().toISOString();
  const items: ProductDetails[] = [];
  const seen = new Set<string>();
  let sponsored = 0;
  for (const page of pages) {
    for (const i of page.itemConnection?.items ?? []) {
      if (!i.upc || !i.productName || seen.has(i.upc)) continue;
      seen.add(i.upc);
      if (i.isSponsored) sponsored++;
      const ps = i.storeSpecificProductDetails?.productStore ?? {};
      const shown = ps.isPriceDisplayable !== false;
      const base = shown && typeof ps.basePrice === "number" ? ps.basePrice : undefined;
      const cur = typeof ps.customerPrice === "number" ? ps.customerPrice : undefined;
      const onSale = Boolean(ps.isOnSale) && base !== undefined && cur !== undefined && cur < base;
      const clearance = typeof ps.clearancePrice === "number" ? ps.clearancePrice : undefined;
      const promo = !shown ? undefined : onSale ? cur : clearance !== undefined && base !== undefined && clearance < base ? clearance : undefined;
      items.push({
        store: "meijer",
        productId: i.upc,
        upc: i.upc,
        name: clean(i.productName),
        imageUrl: biggestImage(i),
        url: urlByUpc.get(i.upc) ?? `https://www.meijer.com/shopping/product/item/${i.upc}`,
        price: base,
        promoPrice: promo,
        stockLevel: i.storeSpecificProductDetails?.productStoreInventory?.stockStatus,
        locationId: storeId,
        scrapedAt: now,
        extra: {
          ...(onSale && ps.priceEndDate ? { promoEnds: ps.priceEndDate } : {}),
          ...(ps.savingsDescription ? { savings: ps.savingsDescription } : {}),
          ...(clearance !== undefined ? { clearancePrice: clearance } : {}),
          ...(i.isPriceByWeight ? { priceByWeight: true } : {}),
        },
      });
    }
  }
  return {
    found: true,
    storeId,
    pageSize,
    totalCount: first.resultCounts?.totalCount ?? first.itemConnection?.totalCount,
    hasNextPage: pages[pages.length - 1].itemConnection?.pageInfo?.hasNextPage,
    group: typeof key[2] === "string" ? key[2] : undefined,
    items,
    sponsored,
  };
}
