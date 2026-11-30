import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { resolveStorefrontCorsOrigin, withCors } from "../cors.server";
import { recordLeft, recordSeen } from "../presence.server";

// Polled by the storefront widget while a chat panel is open so a merchant's
// admin reply (see app.activity.$conversationId.tsx) shows up for the
// shopper without them needing to refresh. Returns "agent" messages — the
// shopper's own messages and the AI's replies are already rendered
// client-side as they're sent — plus the conversation's current
// needsHuman/aiPaused state, so the widget's "connecting you with a team
// member" / "a team member has joined" status (see
// conversation-handoff.server.ts) stays in sync even across a page reload,
// not just from the one-off AICW_HANDOFF sentinel on the reply that
// requested it.
//
// Each poll is also the shopper's presence heartbeat (see presence.server.ts):
// it bumps Conversation.lastSeenAt, throttled, and clears leftAt.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.public.appProxy(request);

  if (!session) {
    return new Response("Unauthorized", { status: 401 });
  }

  const corsOrigin = await resolveStorefrontCorsOrigin(request, session.shop);

  const url = new URL(request.url);
  const conversationId = url.searchParams.get("conversationId")?.trim();
  const sinceParam = url.searchParams.get("since");

  if (!conversationId) {
    return withCors(
      Response.json({ messages: [], needsHuman: false, aiPaused: false }),
      corsOrigin,
    );
  }

  const since = sinceParam ? new Date(sinceParam) : new Date(0);

  const [messages, conversation] = await Promise.all([
    prisma.chatMessage.findMany({
      where: {
        shop: session.shop,
        conversationId,
        role: "agent",
        createdAt: { gt: isNaN(since.getTime()) ? new Date(0) : since },
      },
      orderBy: { createdAt: "asc" },
      take: 50,
    }),
    prisma.conversation.findUnique({
      where: { shop_conversationId: { shop: session.shop, conversationId } },
      select: {
        needsHuman: true,
        aiPaused: true,
        lastSeenAt: true,
        leftAt: true,
      },
    }),
  ]);

  // Presence is best-effort — a failed write must never break the poll that
  // delivers agent replies.
  await recordSeen(session.shop, conversationId, conversation).catch((error) => {
    console.error("Presence write failed:", error);
  });

  return withCors(
    Response.json({
      messages: messages.map((m) => ({
        id: m.id,
        content: m.content,
        createdAt: m.createdAt,
      })),
      needsHuman: conversation?.needsHuman ?? false,
      aiPaused: conversation?.aiPaused ?? false,
    }),
    corsOrigin,
  );
};

// The widget's "shopper left" beacon: navigator.sendBeacon on pagehide, or a
// keepalive fetch when the panel is closed. sendBeacon can only POST and
// sends a text/plain body (CORS-safelisted, so no preflight on a headless
// storefront either), parsed here as JSON regardless of content type.
// Answers 204 — there is nothing for the widget to read back. Also handles
// the resume-link email check (see below).
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.public.appProxy(request);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const corsOrigin = await resolveStorefrontCorsOrigin(request, session.shop);
  const body = (await request.json().catch(() => null)) as {
    conversationId?: unknown;
    event?: unknown;
    email?: unknown;
  } | null;
  const conversationId =
    typeof body?.conversationId === "string" ? body.conversationId.trim() : "";

  // The "agent replied" email's resume link (?aicw=open&cid=…). The widget
  // adopts that conversation only when this says the shopper's email is the
  // one the conversation was started with — so a forwarded link can't bind
  // someone else's browser to a thread its sender can read. Answers only a
  // boolean; never says whether the conversation exists.
  if (body?.event === "resume") {
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const conversation =
      conversationId && email
        ? await prisma.conversation.findUnique({
            where: {
              shop_conversationId: { shop: session.shop, conversationId },
            },
            select: { customerEmail: true },
          })
        : null;
    const ok =
      !!conversation?.customerEmail &&
      conversation.customerEmail.trim().toLowerCase() === email;
    return withCors(Response.json({ ok }), corsOrigin);
  }

  if (conversationId && body?.event === "left") {
    await recordLeft(session.shop, conversationId).catch((error) => {
      console.error("Presence write failed:", error);
    });
  }

  return withCors(new Response(null, { status: 204 }), corsOrigin);
};
