// A headless shop's primary domain is often only its checkout host
// (checkout.example.com) while shoppers browse example.com. Everything the
// Admin API and the catalogue sync hand out points at the primary domain, so
// links have to be re-homed onto the storefront before the model sees them.

// Only paths a storefront serves too. Cart, checkout, account and /cdn urls
// must stay on the shop's own host.
const STOREFRONT_PATHS = "(?:products|collections|pages|blogs|policies)";

function toUrl(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * The origin the shopper is browsing, as reported by the widget. It comes from
 * the client, so it is only trusted when it is plainly the same shop: an
 * origin the merchant allowlisted, the synced storefront itself, or the parent
 * domain of it (example.com for checkout.example.com).
 */
export function resolveShopperStorefront(
  claimed: unknown,
  storeUrl: string | null | undefined,
  allowedOrigins: unknown,
): string | null {
  const origin = toUrl(claimed);
  if (!origin || origin.protocol !== "https:") return null;

  const allowed =
    Array.isArray(allowedOrigins) && allowedOrigins.includes(origin.origin);
  const store = toUrl(storeUrl)?.hostname;
  const sameShop =
    Boolean(store) &&
    origin.hostname.includes(".") &&
    (store === origin.hostname ||
      Boolean(store?.endsWith(`.${origin.hostname}`)));

  return allowed || sameShop ? origin.origin : null;
}

/** Moves storefront links on any of the shop's own hosts onto `origin`. */
export function rewriteStorefrontLinks(
  text: string,
  shopHosts: (string | null | undefined)[],
  origin: string | null,
) {
  if (!origin) return text;

  const hosts = shopHosts
    .map((host) => toUrl(host)?.host ?? host)
    .filter(
      (host): host is string => Boolean(host) && !origin.endsWith(`//${host}`),
    )
    .map((host) => host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (hosts.length === 0) return text;

  // A bare host (the storefront's root) counts too; any other path doesn't.
  const pattern = new RegExp(
    `https?://(?:${hosts.join("|")})(?=/${STOREFRONT_PATHS}(?![\\w-])|/?(?![\\w./?#-])|/?\\.(?!\\w))`,
    "gi",
  );
  return text.replace(pattern, origin);
}
