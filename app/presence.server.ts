import prisma from "./db.server";

// Shopper presence for a chat conversation. The widget only polls
// /apps/chat-widget/messages while its panel is open (every 5 s), so "online"
// here means "has the chat open right now", not merely "is on the site".
//
// Writes are throttled: the poll fires every 5 s but lastSeenAt is only
// rewritten once it is older than SEEN_WRITE_INTERVAL_MS, so an open chat
// costs one UPDATE per ~30 s instead of one per poll. The online window is
// therefore wider than the write interval (two missed writes before a
// shopper counts as gone), and a pagehide/close beacon sets leftAt so a
// shopper who closes the tab shows as left immediately rather than after
// the window runs out.
export const SEEN_WRITE_INTERVAL_MS = 30 * 1000;
const ONLINE_WINDOW_MS = 75 * 1000;

type PresenceFields = {
  lastSeenAt: Date | string | null;
  leftAt: Date | string | null;
};

export type Presence =
  { state: "online" } | { state: "left"; since: Date } | { state: "unknown" };

export function presenceOf(
  conversation: PresenceFields | null | undefined,
  now: Date = new Date(),
): Presence {
  if (!conversation?.lastSeenAt) return { state: "unknown" };
  const lastSeenAt = new Date(conversation.lastSeenAt);
  const leftAt = conversation.leftAt ? new Date(conversation.leftAt) : null;

  if (leftAt && leftAt >= lastSeenAt) return { state: "left", since: leftAt };
  if (now.getTime() - lastSeenAt.getTime() <= ONLINE_WINDOW_MS) {
    return { state: "online" };
  }
  return { state: "left", since: lastSeenAt };
}

function relativeMinutes(since: Date, now: Date) {
  const minutes = Math.max(
    0,
    Math.round((now.getTime() - since.getTime()) / 60000),
  );
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} d ago`;
}

/** "Online" / "Left 5 min ago" / null (no presence recorded yet). */
export function presenceLabel(
  conversation: PresenceFields | null | undefined,
  now: Date = new Date(),
): string | null {
  const presence = presenceOf(conversation, now);
  if (presence.state === "online") return "Online";
  if (presence.state === "left")
    return `Left ${relativeMinutes(presence.since, now)}`;
  return null;
}

/**
 * Called from the widget's messages poll. Clears leftAt (the shopper is back)
 * and bumps lastSeenAt, but only when that would change something worth
 * storing — see SEEN_WRITE_INTERVAL_MS.
 */
export async function recordSeen(
  shop: string,
  conversationId: string,
  current: PresenceFields | null,
  now: Date = new Date(),
) {
  if (!current) return;
  const lastSeenAt = current.lastSeenAt ? new Date(current.lastSeenAt) : null;
  const stale =
    !lastSeenAt ||
    now.getTime() - lastSeenAt.getTime() >= SEEN_WRITE_INTERVAL_MS;
  if (!stale && !current.leftAt) return;

  await prisma.conversation.update({
    where: { shop_conversationId: { shop, conversationId } },
    data: { lastSeenAt: now, leftAt: null },
  });
}

/** The widget's close/pagehide beacon. A no-op for unknown conversations. */
export async function recordLeft(
  shop: string,
  conversationId: string,
  now: Date = new Date(),
) {
  await prisma.conversation.updateMany({
    where: { shop, conversationId },
    data: { leftAt: now },
  });
}
