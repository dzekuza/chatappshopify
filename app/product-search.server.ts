/**
 * Keyword handling shared by the searchProducts tool of both chat routes.
 *
 * Shopify requires every word of a search to match the same product, so two
 * model names in one search ("Vela Lyra") find nothing. Each model is searched
 * on its own and the results are merged.
 */

const MAX_TERMS = 5;
const MAX_RESULTS = 5;
const IGNORED_WORDS = new Set(["and", "or", "the", "for", "with", "ir", "ar"]);

type FoundProduct = Record<string, unknown>;

export function searchTerms(queries: string[] | undefined): string[] {
  const terms = (queries ?? [])
    .flatMap((query) => query.split(/[,;]/))
    .map((term) => term.trim())
    .filter(Boolean);
  return [...new Set(terms)].slice(0, MAX_TERMS);
}

function titleMatchesFirst(products: FoundProduct[], term: string) {
  const needle = term.toLowerCase();
  const matches = (p: FoundProduct) =>
    String(p.title ?? "")
      .toLowerCase()
      .includes(needle);
  return [...products.filter(matches), ...products.filter((p) => !matches(p))];
}

/**
 * Runs one search per term (or a single browse when there are none). A term of
 * several words that finds nothing is retried word by word, for when the model
 * still sends "Vela Lyra" as one. Results alternate between terms, so every
 * model asked about gets a place.
 */
export async function searchEachTerm(
  terms: string[],
  search: (keyword: string | undefined) => Promise<FoundProduct[]>,
): Promise<FoundProduct[]> {
  const groups: FoundProduct[][] = [];
  if (terms.length === 0) {
    groups.push(await search(undefined));
  }
  for (const term of terms) {
    const found = await search(term);
    const words = term
      .split(/\s+/)
      .filter((w) => w.length > 2 && !IGNORED_WORDS.has(w.toLowerCase()));
    if (found.length > 0 || words.length < 2) {
      groups.push(titleMatchesFirst(found, term));
      continue;
    }
    for (const word of words.slice(0, MAX_TERMS)) {
      groups.push(titleMatchesFirst(await search(word), word));
    }
  }

  const merged: FoundProduct[] = [];
  const seenHandles = new Set<string>();
  const longest = Math.max(0, ...groups.map((group) => group.length));
  for (let index = 0; index < longest; index += 1) {
    for (const group of groups) {
      const product = group[index];
      const handle = String(product?.handle ?? "");
      if (!handle || seenHandles.has(handle)) continue;
      seenHandles.add(handle);
      merged.push(product);
    }
  }
  return merged.slice(0, Math.max(MAX_RESULTS, groups.length));
}
