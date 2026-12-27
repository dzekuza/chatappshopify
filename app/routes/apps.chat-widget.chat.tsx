import type { ActionFunctionArgs } from "react-router";
import { streamText, tool, stepCountIs, type ModelMessage } from "ai";
import {
  MAX_REPLY_STEPS,
  ensureTextReply,
  reserveLastStepForText,
  writeReplyInstruction,
} from "../chat-text-reply.server";
import {
  resolveShopperStorefront,
  rewriteStorefrontLinks,
} from "../storefront-links.server";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { z } from "zod";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  corsHeaders,
  corsPreflightResponse,
  resolveStorefrontCorsOrigin,
  withCors,
} from "../cors.server";
import {
  notifyAssistantMessage,
  notifyHandoffRequested,
  notifyShopperMessage,
} from "../telegram.server";
import { syncShopifyCustomer } from "../shopify-customer-sync.server";
import { syncKlaviyoProfile } from "../klaviyo.server";
import { describeRange, withMediaFragment } from "../media-timestamp";
import {
  countConversationsThisMonth,
  FREE_PLAN_MONTHLY_CONVERSATIONS,
  hasActiveSubscription,
  hasUnlimitedConversations,
} from "../billing.server";
import {
  FACTUAL_ACCURACY_GUARDRAILS,
  merchantPersonaPrompt,
  storeContextPrompt,
} from "../chat-guardrails.server";
import { matchKnowledgeEntry } from "../knowledge-query-matcher.server";
import {
  plainTextResponse,
  textStreamWithProductCardsAndNavigation,
  productHandlesIn,
  createStatusChannel,
  type NavigateTarget,
} from "../product-card-stream.server";
import { searchEachTerm, searchTerms } from "../product-search.server";
import {
  parseQuestions,
  parseWorkflowAnswers,
  workflowRecommendationPrompt,
  type WorkflowAnswer,
  type WorkflowQuestion,
} from "../workflows";
import {
  fallbackGeminiModel,
  resolveGeminiModel,
} from "../gemini-model.server";
import { withModelFallback } from "../gemini-fallback.server";
import {
  AI_UNAVAILABLE_MESSAGE,
  recordAiFailure,
  recordAiSuccess,
} from "../ai-status.server";
import {
  MAX_PRODUCT_DESCRIPTION_CHARS,
  STOCK_TOOL_INSTRUCTION,
  summarizeVariants,
} from "../product-variants.server";
import {
  catalogOverviewPrompt,
  storePagesPrompt,
  catalogEntriesPrompt,
  storefrontPrompt,
} from "../catalog-context.server";

const MAX_MESSAGES = 20;

const LANGUAGE_NAMES: Record<string, string> = {
  en: "English",
  lt: "Lithuanian",
  lv: "Latvian",
  et: "Estonian",
  pl: "Polish",
  de: "German",
  ru: "Russian",
  es: "Spanish",
  fr: "French",
  it: "Italian",
  pt: "Portuguese",
  nl: "Dutch",
  sv: "Swedish",
  no: "Norwegian",
  da: "Danish",
  fi: "Finnish",
};

function languageInstruction(language: string) {
  if (!language || language === "auto") {
    return "Detect the language the shopper is writing in and always respond in that same language.";
  }
  const name = LANGUAGE_NAMES[language] ?? language;
  return `Always respond in ${name}, regardless of the language the shopper writes in.`;
}

const ORDER_TOOL_INSTRUCTION =
  "Use the lookupOrder tool to answer questions about an order's status, " +
  "fulfillment, or tracking. Only ever share the details it returns — if it " +
  "reports the order could not be verified, tell the shopper you can't pull " +
  "up that order with the contact details on file and offer to connect them " +
  "with a human, rather than guessing or asking them to repeat sensitive info.";

const PERSONALIZATION_TOOL_INSTRUCTION =
  "Use the getPurchaseHistory tool when it would help tailor a recommendation " +
  "— e.g. the shopper asks what to get, mentions liking something they " +
  "already own, or asks for something similar to a past order. Weave past " +
  "purchases into the recommendation naturally (e.g. 'since you bought X, " +
  "you might like Y') instead of just listing their order history back to " +
  "them. If it returns no history, just recommend normally without " +
  "mentioning the lookup.";

const HANDOFF_TOOL_INSTRUCTION =
  "If the shopper asks to speak with a human, a real person, or store staff " +
  "— or seems frustrated and asks for escalation — call the " +
  "requestHumanHandoff tool once, then let them know a team member has been " +
  "notified and will follow up shortly. Don't promise to keep fully " +
  "answering further questions in the meantime — every message after this " +
  "one gets a short holding reply instead (see NEEDS_HUMAN_HOLDING_MESSAGE) " +
  "until someone actually joins, so this turn's reply is the shopper's one " +
  "real answer until then.";

// Sent in place of a normal AI turn for every message after the shopper has
// already asked for a human (needsHuman) but no one has joined yet
// (aiPaused still false) — see the early return below. A merchant asked for
// this explicitly: once a human's been requested, further questions should
// get a short "team's on it" notice instead of the AI continuing to fully
// answer with tool calls, which read as the bot ignoring the request.
const NEEDS_HUMAN_HOLDING_MESSAGE =
  "I've already flagged this for our team — they'll be with you shortly. " +
  "I'll hold off on a full answer until they join, but let me know if it's " +
  "urgent and I'll do my best to help.";

const NAVIGATE_TOOL_INSTRUCTION =
  "Call the navigateToProduct tool when the shopper is asking about, or you " +
  "are confidently recommending, ONE specific product they should go look " +
  "at — for example they name a product, ask to see or open its page, or " +
  "you're making a single clear recommendation and they seem ready to view " +
  "it. Call searchProducts first if you haven't already, then pass that " +
  "product's exact url and title to navigateToProduct — this sends the " +
  "shopper's browser straight to that product page. Never call it when " +
  "showing a list of several options for them to browse, and call it at " +
  "most once per reply. Still write a short reply confirming you're taking " +
  "them there.";

// A shopper's attached image rides along as a bare Shopify Files CDN url on
// its own line in the message content — the same convention
// knowledgeBasePrompt uses for merchant media — so it persists and renders
// inline client-side (see extractMedia in ai-chat-widget.js) with no schema
// change. Here it's pulled back out and handed to Gemini as an actual vision
// input instead of just text the model would otherwise only be able to echo.
const ATTACHMENT_IMAGE_URL_REGEX =
  /https?:\/\/\S+\.(?:jpe?g|png|gif|webp)(?:\?\S*)?/i;

// The regex above matches on shape alone, but message text is shopper input
// — without this allowlist a shopper could type any "https://…/x.jpg"-shaped
// url (an internal address, a cloud metadata endpoint, etc.) and have it
// handed straight to the model as an image-fetch target (SSRF). Only ever
// treat a match as a real attachment when it's actually the Shopify Files
// CDN host our own apps.chat-widget.upload.tsx uploads to.
const ALLOWED_ATTACHMENT_HOSTS = new Set(["cdn.shopify.com"]);

function isAllowedAttachmentUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    ALLOWED_ATTACHMENT_HOSTS.has(
      parsed.hostname.toLowerCase().replace(/\.$/, ""),
    )
  );
}

function toGeminiMessageContent(content: string): ModelMessage["content"] {
  const match = content.match(ATTACHMENT_IMAGE_URL_REGEX);
  if (!match || !isAllowedAttachmentUrl(match[0])) return content;

  const url = match[0];
  const text = (
    content.slice(0, match.index) +
    content.slice((match.index ?? 0) + url.length)
  ).trim();

  return [
    ...(text ? [{ type: "text" as const, text }] : []),
    { type: "image" as const, image: url },
  ];
}

function normalizePhone(value: string | null | undefined) {
  return (value ?? "").replace(/\D/g, "").slice(-9);
}

function normalizeOrderNumber(value: string) {
  const digits = value.replace(/\D/g, "");
  return digits ? `#${digits}` : "";
}

type KnowledgeCollection = { id: string; title?: string; handle?: string };

function collectionIdFilter(knowledgeCollections: unknown) {
  const collections = Array.isArray(knowledgeCollections)
    ? (knowledgeCollections as KnowledgeCollection[])
    : [];
  const ids = collections
    .map((c) =>
      String(c?.id ?? "").replace(/^gid:\/\/shopify\/Collection\//, ""),
    )
    .filter(Boolean);
  if (ids.length === 0) return "";
  return `(${ids.map((id) => `collection_id:${id}`).join(" OR ")})`;
}

// Combines a shopper's free-text keywords (optional — omitted when they're
// just browsing, e.g. "what do you sell") with the merchant's collection
// scope into a single Shopify search query. Joining with a leading " AND "
// when there's no keyword term produces an invalid query that silently
// matches nothing, which is what caused "I couldn't find any products" for
// generic browsing questions.
//
// Only ever call this when at most one of the two is actually present — a
// bare keyword AND'd with a parenthesized collection_id OR-group is a
// separate, confirmed Shopify Admin search-query quirk that also silently
// returns zero results even when the keyword alone, and the collection
// group alone, both match. See collectionGidSet + the searchProducts tool
// below for how that combination is actually handled (fetch by keyword,
// filter to the allowed collections in code).
function buildProductQuery(
  keywords: string | undefined,
  collectionFilter: string,
) {
  return [keywords?.trim(), collectionFilter].filter(Boolean).join(" AND ");
}

// On a headless (Hydrogen/Oxygen) store, `onlineStoreUrl` points at the
// Shopify-hosted default `*.myshopify.com` domain — a product can still be
// published to that classic "Online Store" sales channel even though the
// shop never shows it to anyone — not the real storefront (e.g.
// https://ohubo.com) configured in catalogSync.storeUrl, so it isn't a link
// a shopper should ever be handed. Prefer the configured storefront base
// there; elsewhere onlineStoreUrl (or the relative-path fallback, which
// resolves correctly since the widget only ever runs embedded on the
// storefront it's searching) is still right.
function buildProductUrl(
  product: { handle?: unknown; onlineStoreUrl?: unknown },
  catalogSync: { storeUrl: string | null; platform: string | null } | null,
  shopperOrigin: string | null,
) {
  const handle = product.handle ? String(product.handle) : null;
  if (shopperOrigin && handle) return `${shopperOrigin}/products/${handle}`;
  if (catalogSync?.platform === "headless" && catalogSync.storeUrl && handle) {
    return `${catalogSync.storeUrl}/products/${handle}`;
  }
  return (
    (product.onlineStoreUrl as string | undefined) ||
    (handle ? `/products/${handle}` : null)
  );
}

// Raw collection GIDs (not the query-string fragment collectionIdFilter
// builds) for the code-side filtering path above — compared directly
// against the `collections(first: N) { nodes { id } }` a search result
// carries.
function collectionGidSet(knowledgeCollections: unknown): Set<string> {
  const collections = Array.isArray(knowledgeCollections)
    ? (knowledgeCollections as KnowledgeCollection[])
    : [];
  return new Set(collections.map((c) => String(c?.id ?? "")).filter(Boolean));
}

type KnowledgeEntryRow = {
  type: string;
  question: string | null;
  answer: string;
  productTitle: string | null;
  productHandle: string | null;
  mediaType: string | null;
  mediaUrl: string | null;
  mediaStartSeconds: number | null;
  mediaEndSeconds: number | null;
};

// A video's merchant-marked slice rides along as a `#t=start,end` media
// fragment on the URL — the model only ever echoes the URL, so that's the
// only channel the range can travel through. The separate "Video timestamp"
// line is there so the assistant can also say it out loud.
function mediaLine(entry: KnowledgeEntryRow) {
  if (!entry.mediaUrl) return "";
  if (entry.mediaType === "image") return `\nImage: ${entry.mediaUrl}`;
  const url = withMediaFragment(
    entry.mediaUrl,
    entry.mediaStartSeconds,
    entry.mediaEndSeconds,
  );
  const range = describeRange(entry.mediaStartSeconds, entry.mediaEndSeconds);
  return range
    ? `\nVideo: ${url}\nVideo timestamp: the relevant part is ${range}`
    : `\nVideo: ${url}`;
}

// Appended (only to the outgoing stream, never to the persisted ChatMessage —
// see the two plainTextResponse call sites below) so the widget can render
// the question's preset answers as buttons, same sentinel-comment convention
// as AICW_PRODUCTS/AICW_NAVIGATE in product-card-stream.server.ts.
function workflowQuestionResponseText(question: WorkflowQuestion) {
  if (question.options.length === 0) return question.text;
  return `${question.text}\n\n<!--AICW_WORKFLOW_OPTIONS:${JSON.stringify(question.options)}-->`;
}

function knowledgeBasePrompt(entries: KnowledgeEntryRow[]) {
  const freeform = entries.filter((e) => e.type !== "product");
  const productNotes = entries.filter((e) => e.type === "product");
  const sections: string[] = [];

  if (freeform.length > 0) {
    const items = freeform
      .map(
        (e, i) => `${i + 1}. Q: ${e.question}\nA: ${e.answer}${mediaLine(e)}`,
      )
      .join("\n\n");
    sections.push(
      "You have the following store-specific FAQ entries. If the shopper's " +
        "question matches one of these — even if worded differently — reply " +
        "using that answer (light rewording for tone is fine, but keep the " +
        "facts exactly as given). If an entry has an Image or Video line, " +
        "include just the bare URL on its own line at the end of your reply " +
        "— no 'Image:'/'Video:' label, just the URL by itself — so it can " +
        "be shown to the shopper. Copy that URL character for character, " +
        "including any '#t=...' part at the end — that's what makes the " +
        "video start at the right moment. If the entry also has a 'Video " +
        "timestamp' line, say that time range in your own words just " +
        'before the URL (e.g. "it\'s shown from 0:10 to 0:15"), and never ' +
        "put the timestamp line itself in your reply. Don't use these " +
        "answers for unrelated questions.\n\n" +
        items,
    );
  }

  if (productNotes.length > 0) {
    const items = productNotes
      .map(
        (e, i) =>
          `${i + 1}. Product: ${e.productTitle}\nNote: ${e.answer}${mediaLine(e)}`,
      )
      .join("\n\n");
    sections.push(
      "You have the following merchant-added notes tied to specific " +
        "products. Whenever you recommend or discuss one of these products " +
        "by name, weave its note in naturally alongside the live product " +
        "data from searchProducts — don't just recite it verbatim. If a " +
        "note has an Image or Video line, include just the bare URL on its " +
        "own line — no 'Image:'/'Video:' label, just the URL by itself, " +
        "copied character for character including any '#t=...' part. If " +
        "the note also has a 'Video timestamp' line, say that time range " +
        "in your own words just before the URL, and never put the " +
        "timestamp line itself in your reply. " +
        "Don't mention a note for a product the shopper isn't asking " +
        "about.\n\n" +
        items,
    );
  }

  return sections.join("\n\n");
}

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") {
    return corsPreflightResponse(request);
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const { session, admin } = await authenticate.public.appProxy(request);

  if (!session || !admin) {
    return new Response("Unauthorized", { status: 401 });
  }

  const settings = await prisma.widgetSettings.findUnique({
    where: { shop: session.shop },
  });

  // Resolved from the row already loaded above. A headless storefront calls
  // this endpoint cross-origin (see cors.server.ts); every response below has
  // to carry the header or the shopper sees a generic failure with the real
  // answer sitting unread in a blocked response.
  const corsOrigin = await resolveStorefrontCorsOrigin(
    request,
    session.shop,
    settings?.storefrontOrigins,
  );
  const cors = (response: Response) => withCors(response, corsOrigin);

  if (!settings || !settings.enabled) {
    return cors(new Response("Chat widget is disabled", { status: 403 }));
  }

  if (!process.env.GEMINI_API_KEY) {
    return cors(
      new Response("AI is not configured for this store", { status: 503 }),
    );
  }

  const body = await request.json();
  const incoming: unknown[] = Array.isArray(body?.messages)
    ? body.messages
    : [];

  const messages: ModelMessage[] = incoming
    .filter(
      (m: unknown): m is { role: string; content: string } =>
        typeof m === "object" &&
        m !== null &&
        "role" in m &&
        "content" in m &&
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string",
    )
    .slice(-MAX_MESSAGES)
    .map((m) => ({ role: m.role, content: m.content }) as ModelMessage);

  // Set only on the very first request of a guided workflow — the topic
  // button click itself, before the shopper has typed anything — so
  // `messages` is legitimately empty in that one case.
  const startWorkflowId =
    typeof body?.startWorkflowId === "string" && body.startWorkflowId.trim()
      ? body.startWorkflowId.trim()
      : null;

  if (messages.length === 0 && !startWorkflowId) {
    return cors(new Response("No message provided", { status: 400 }));
  }

  const conversationId =
    typeof body?.conversationId === "string" && body.conversationId.trim()
      ? body.conversationId.trim()
      : crypto.randomUUID();

  const existingConversation = await prisma.conversation.findUnique({
    where: { shop_conversationId: { shop: session.shop, conversationId } },
  });

  let conversationRecord = existingConversation;

  if (!existingConversation) {
    // Free-plan cap. Counting first keeps this free of an Admin API call for
    // every chat — the subscription is only looked up once a shop is actually
    // at the cap. Conversations already under way are unaffected, since this
    // branch only runs when a new one is being created.
    const conversationsThisMonth = await countConversationsThisMonth(
      session.shop,
    );
    if (
      conversationsThisMonth >= FREE_PLAN_MONTHLY_CONVERSATIONS &&
      !hasUnlimitedConversations(session.shop)
    ) {
      // A redeemed unlock code (see plan.server.ts) counts as paid the same
      // as a real Shopify subscription — both Monthly and Pro plan include
      // unlimited conversations.
      const isPaid =
        Boolean(settings.planOverride) || (await hasActiveSubscription(admin));
      if (!isPaid) {
        return cors(
          new Response(
            "This store has reached its monthly chat limit. Please contact the store directly.",
            { status: 402 },
          ),
        );
      }
    }

    const contact = (body?.contact ?? {}) as Record<string, unknown>;
    const customerName =
      typeof contact.name === "string" ? contact.name.trim() : "";
    const customerEmail =
      typeof contact.email === "string" ? contact.email.trim() : "";
    const customerPhone =
      typeof contact.phone === "string" ? contact.phone.trim() : "";

    const customerEmailValid =
      !!customerEmail &&
      customerEmail.length <= 254 &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail);

    if (!customerName || !customerEmailValid) {
      return cors(
        new Response(
          "Name and a valid email address are required to start a conversation",
          { status: 400 },
        ),
      );
    }

    // Set only when a proactive teaser is what opened the panel, so the
    // merchant can tell a prompted conversation from one the shopper started
    // on their own. Untrusted client input — it's an opaque attribution label,
    // never used to look anything up.
    const proactiveRuleId =
      typeof body?.proactiveRuleId === "string" && body.proactiveRuleId.trim()
        ? body.proactiveRuleId.trim().slice(0, 64)
        : null;

    conversationRecord = await prisma.conversation.create({
      data: {
        shop: session.shop,
        conversationId,
        customerName,
        customerEmail: customerEmail || null,
        customerPhone: customerPhone || null,
        proactiveRuleId,
        lastSeenAt: new Date(),
      },
    });

    // Fire-and-forget — see each module's own doc comment for why these
    // never block or fail the chat response. Both are opt-in per shop:
    // Shopify via the Settings toggle, Klaviyo via connecting an API key —
    // neither runs for a shop that hasn't turned it on.
    const syncedContact = {
      name: customerName,
      email: customerEmail,
      phone: customerPhone || null,
    };
    if (settings.syncCustomersToShopify) {
      syncShopifyCustomer(admin, syncedContact);
    }
    syncKlaviyoProfile(settings.klaviyoApiKey, syncedContact);
  }

  // Remember which storefront the shopper is on, so an emailed agent reply can
  // link back to it. Runs until one is recorded, which also covers
  // conversations started before the column existed.
  if (body?.storefrontOrigin && !conversationRecord?.storefrontOrigin) {
    const sync = await prisma.catalogSync.findUnique({
      where: { shop: session.shop },
      select: { storeUrl: true },
    });
    const storefrontOrigin = resolveShopperStorefront(
      body.storefrontOrigin,
      sync?.storeUrl,
      settings.storefrontOrigins,
    );
    if (storefrontOrigin) {
      await prisma.conversation.update({
        where: { shop_conversationId: { shop: session.shop, conversationId } },
        data: { storefrontOrigin },
      });
    }
  }

  // Starting a guided workflow — the topic button click itself, before the
  // shopper has answered anything. Questions are served deterministically
  // (no model call) until the last one, so this returns immediately with the
  // workflow's first question.
  if (startWorkflowId && !conversationRecord?.workflowId) {
    const workflow = await prisma.workflow.findFirst({
      where: { id: startWorkflowId, shop: session.shop, enabled: true },
    });
    const questions = workflow ? parseQuestions(workflow.questions) : [];
    const firstQuestion = questions[0];

    if (!workflow || !firstQuestion) {
      return cors(new Response("Workflow not found", { status: 404 }));
    }

    await prisma.conversation.update({
      where: { shop_conversationId: { shop: session.shop, conversationId } },
      data: {
        workflowId: workflow.id,
        workflowQuestionIndex: 0,
        workflowAnswers: [],
      },
    });

    await prisma.chatMessage.create({
      data: {
        shop: session.shop,
        conversationId,
        role: "assistant",
        content: firstQuestion.text,
      },
    });

    notifyAssistantMessage({
      shop: session.shop,
      conversationId,
      content: firstQuestion.text,
    });

    return cors(
      plainTextResponse(workflowQuestionResponseText(firstQuestion), {
        "X-Conversation-Id": conversationId,
      }),
    );
  }

  const lastMessage =
    messages.length > 0 ? messages[messages.length - 1] : null;
  if (lastMessage && lastMessage.role === "user") {
    await prisma.chatMessage.create({
      data: {
        shop: session.shop,
        conversationId,
        role: "user",
        content: String(lastMessage.content),
      },
    });

    notifyShopperMessage({
      shop: session.shop,
      conversationId,
      customerName: conversationRecord?.customerName ?? "Shopper",
      content: String(lastMessage.content),
      isNewConversation: !existingConversation,
    });
  }

  // A human agent has taken this conversation over (admin reply or Telegram
  // reply — see conversation-handoff.server.ts). The shopper's message above
  // is still saved and still relayed to Telegram, but the AI stays silent
  // until the merchant explicitly resumes it — an empty reply here is the
  // client's signal (ai-chat-widget.js) to drop the empty assistant bubble
  // rather than show one that never fills in.
  if (conversationRecord?.aiPaused) {
    return cors(plainTextResponse("", { "X-Conversation-Id": conversationId }));
  }

  // The shopper already asked for a human on an earlier turn (needsHuman)
  // and no one has joined yet (aiPaused still false, handled above) —
  // rather than keep fully answering with tool calls, send a short holding
  // reply instead. The very turn that *requests* the handoff still gets a
  // full AI reply (conversationRecord here reflects state from before this
  // turn, so it isn't true yet on that first turn — see
  // requestHumanHandoff's execute below, which is what actually sets it).
  if (conversationRecord?.needsHuman) {
    await prisma.chatMessage.create({
      data: {
        shop: session.shop,
        conversationId,
        role: "assistant",
        content: NEEDS_HUMAN_HOLDING_MESSAGE,
      },
    });

    notifyAssistantMessage({
      shop: session.shop,
      conversationId,
      content: NEEDS_HUMAN_HOLDING_MESSAGE,
    });

    return cors(
      plainTextResponse(NEEDS_HUMAN_HOLDING_MESSAGE, {
        "X-Conversation-Id": conversationId,
      }),
    );
  }

  // Continuing a guided workflow — the shopper's message above is the answer
  // to the current question, not a free-form chat message.
  let workflowRecommendationContext: string | null = null;

  if (
    conversationRecord?.workflowId &&
    !conversationRecord.workflowCompletedAt &&
    lastMessage &&
    lastMessage.role === "user"
  ) {
    const workflow = await prisma.workflow.findFirst({
      where: { id: conversationRecord.workflowId, shop: session.shop },
    });
    const questions = workflow ? parseQuestions(workflow.questions) : [];
    const currentIndex = conversationRecord.workflowQuestionIndex ?? 0;
    const currentQuestion = questions[currentIndex];

    if (workflow && currentQuestion) {
      const priorAnswers = parseWorkflowAnswers(
        conversationRecord.workflowAnswers,
      );
      const nextAnswers: WorkflowAnswer[] = [
        ...priorAnswers,
        {
          questionId: currentQuestion.id,
          question: currentQuestion.text,
          answer: String(lastMessage.content),
        },
      ];
      const nextIndex = currentIndex + 1;
      const nextQuestion = questions[nextIndex];

      if (nextQuestion) {
        // More questions remain — serve the next one deterministically.
        await prisma.conversation.update({
          where: {
            shop_conversationId: { shop: session.shop, conversationId },
          },
          data: {
            workflowQuestionIndex: nextIndex,
            workflowAnswers: nextAnswers,
          },
        });

        await prisma.chatMessage.create({
          data: {
            shop: session.shop,
            conversationId,
            role: "assistant",
            content: nextQuestion.text,
          },
        });

        notifyAssistantMessage({
          shop: session.shop,
          conversationId,
          content: nextQuestion.text,
        });

        return cors(
          plainTextResponse(workflowQuestionResponseText(nextQuestion), {
            "X-Conversation-Id": conversationId,
          }),
        );
      }

      // That was the last question — mark the workflow complete and fall
      // through into the normal AI turn below, with the accumulated answers
      // folded into the system prompt so the model recommends a product.
      await prisma.conversation.update({
        where: { shop_conversationId: { shop: session.shop, conversationId } },
        data: {
          workflowQuestionIndex: nextIndex,
          workflowAnswers: nextAnswers,
          workflowCompletedAt: new Date(),
        },
      });

      workflowRecommendationContext = workflowRecommendationPrompt(
        workflow.topicLabel,
        nextAnswers,
      );
    }
  }

  // Contact on file for this conversation — used to verify order-lookup
  // requests so the AI can never be tricked into reading a stranger's order
  // just because it knows an order number.
  const conversationContact =
    existingConversation ??
    (await prisma.conversation.findUnique({
      where: { shop_conversationId: { shop: session.shop, conversationId } },
    }));

  const google = createGoogleGenerativeAI({
    apiKey: settings.geminiApiKey || process.env.GEMINI_API_KEY,
  });
  const usesOwnKey = Boolean(settings.geminiApiKey);
  const geminiModel = resolveGeminiModel(
    settings.geminiModel,
    Boolean(settings.geminiApiKey),
  );
  const collectionFilter = collectionIdFilter(settings.knowledgeCollections);
  const allowedCollectionGids = collectionGidSet(settings.knowledgeCollections);
  // These 6 reads only ever depend on `session.shop` and nothing computed
  // above, so they're batched into one $transaction instead of 6 separate
  // awaited round trips. DATABASE_URL is pinned to connection_limit=1 (see
  // db.server.ts) — a serverless function sharing a pooler with another
  // app's data — so 6 individually-awaited queries each pay a full
  // Vercel-to-Supabase network round trip in strict sequence. Prisma's
  // array-form $transaction sends them as one batched request over that
  // same single connection instead, which is what was actually making every
  // chat turn (and especially a workflow's final "recommend a product" turn,
  // which also has its own extra writes before this point) feel slow before
  // the Gemini call even starts.
  const [
    knowledgeEntries,
    storeAudit,
    catalogProducts,
    catalogSync,
    storePages,
    catalogEntries,
  ] = await prisma.$transaction([
    prisma.knowledgeEntry.findMany({
      where: { shop: session.shop },
    }),
    prisma.storeAudit.findUnique({
      where: { shop: session.shop },
      select: { storeContext: true },
    }),
    // The synced catalogue snapshot and page index (see
    // catalog-sync.server.ts). Both are orientation only — the snapshot
    // deliberately holds no inventory, so availability still comes from
    // the live searchProducts call below.
    prisma.catalogProduct.findMany({
      where: { shop: session.shop },
      select: {
        title: true,
        productType: true,
        vendor: true,
        minPrice: true,
        maxPrice: true,
        currency: true,
        collectionTitles: true,
      },
    }),
    prisma.catalogSync.findUnique({
      where: { shop: session.shop },
      select: { storeUrl: true, platform: true },
    }),
    prisma.storePage.findMany({
      where: { shop: session.shop },
      select: { url: true, title: true, type: true },
      orderBy: { type: "asc" },
    }),
    prisma.catalogEntry.findMany({
      where: { shop: session.shop },
      select: { type: true, title: true, content: true },
      orderBy: [{ type: "asc" }, { title: "asc" }],
    }),
  ]);

  // Where the shopper actually is — links must point there, not at the
  // primary (checkout) domain. See storefront-links.server.ts.
  const shopperOrigin = resolveShopperStorefront(
    body?.storefrontOrigin,
    catalogSync?.storeUrl,
    settings.storefrontOrigins,
  );
  const rewriteLinks = (text: string) =>
    rewriteStorefrontLinks(
      text,
      [catalogSync?.storeUrl, session.shop],
      shopperOrigin,
    );

  // Log the shopper's question for the "top unanswered questions" panel —
  // only real storefront traffic, never the admin preview (see
  // app.chat-widget.preview.tsx). Fire-and-forget: a logging failure should
  // never block the chat response.
  if (lastMessage && lastMessage.role === "user") {
    const { matched, matchedEntryId } = matchKnowledgeEntry(
      String(lastMessage.content),
      knowledgeEntries,
    );
    prisma.knowledgeQuery
      .create({
        data: {
          shop: session.shop,
          conversationId,
          question: String(lastMessage.content),
          matched,
          matchedEntryId,
        },
      })
      .catch(() => {});
  }

  // Captures the most recent searchProducts results so they can be rendered
  // as product cards on the client — see the sentinel appended to the
  // response stream below.
  let lastProductResults: unknown[] | null = null;
  // Set by the navigateToProduct tool when the assistant wants to send the
  // shopper's browser to a specific product page — see the sentinel
  // appended to the response stream below.
  let navigateTarget: NavigateTarget | null = null;
  // Set by the requestHumanHandoff tool so the widget can show a "connecting
  // you with a team member" loader immediately, without waiting on its next
  // messages.tsx poll — see the sentinel appended to the response stream
  // below.
  let handoffRequested = false;
  // Tells the widget what the tools are doing, shown while the shopper waits.
  const status = createStatusChannel(body?.status === true);

  const model = withModelFallback(
    google(geminiModel),
    google(fallbackGeminiModel(geminiModel)),
    usesOwnKey ? session.shop : "shared-key",
  );
  const system = rewriteLinks(
    [
      merchantPersonaPrompt(settings.systemPrompt),
      storeContextPrompt(storeAudit?.storeContext),
      languageInstruction(settings.language),
      knowledgeBasePrompt(knowledgeEntries),
      catalogOverviewPrompt(catalogProducts),
      storePagesPrompt(storePages),
      catalogEntriesPrompt(catalogEntries),
      storefrontPrompt(
        catalogSync?.storeUrl ?? null,
        catalogSync?.platform ?? null,
      ),
      STOCK_TOOL_INSTRUCTION,
      ORDER_TOOL_INSTRUCTION,
      PERSONALIZATION_TOOL_INSTRUCTION,
      HANDOFF_TOOL_INSTRUCTION,
      NAVIGATE_TOOL_INSTRUCTION,
      workflowRecommendationContext,
      // Last, so it overrides anything the merchant configured above.
      FACTUAL_ACCURACY_GUARDRAILS,
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
  const modelMessages = messages.map((m) =>
    m.role === "user"
      ? ({
          role: m.role,
          content: toGeminiMessageContent(String(m.content)),
        } as ModelMessage)
      : ({ ...m, content: rewriteLinks(String(m.content)) } as ModelMessage),
  );
  // Upper bound on a reply that has started but then stalls, so a hung Gemini
  // stream ends in the "assistant unavailable" message instead of running
  // until Vercel kills the function at 300 s. The no-output-yet case is
  // handled faster by withModelFallback.
  const timeout = { chunkMs: 30_000, totalMs: 120_000 };
  // A model call that throws is the only signal the merchant ever gets that
  // their Gemini key is exhausted or invalid, so it's recorded rather than
  // swallowed — the Plans page reads it back. See ai-status.server.ts.
  const onError = ({ error }: { error: unknown }) => {
    recordAiFailure(session.shop, error, usesOwnKey).catch(() => {});
  };
  const saveReply = async ({ text }: { text: string }) => {
    recordAiSuccess(session.shop).catch(() => {});
    if (text) {
      await prisma.chatMessage.create({
        data: {
          shop: session.shop,
          conversationId,
          role: "assistant",
          content: text,
        },
      });

      notifyAssistantMessage({
        shop: session.shop,
        conversationId,
        content: text,
      });
    }
  };

  const fetchProducts = async (
    query: string,
    first: number,
    // Keyword searches want the closest match first; see below for the rest.
    byRelevance = false,
  ): Promise<Record<string, unknown>[]> => {
    const response = await admin.graphql(
      `#graphql
        query SearchProducts($query: String!, $first: Int!, $sortKey: ProductSortKeys!, $reverse: Boolean!) {
          products(first: $first, query: $query, sortKey: $sortKey, reverse: $reverse) {
            nodes {
              title
              handle
              onlineStoreUrl
              priceRangeV2 {
                minVariantPrice {
                  amount
                  currencyCode
                }
              }
              featuredImage {
                url
              }
              totalInventory
              productType
              description
              variants(first: 25) {
                nodes {
                  title
                  availableForSale
                  selectedOptions {
                    name
                    value
                  }
                }
              }
              collections(first: 20) {
                nodes {
                  id
                }
              }
            }
          }
        }`,
      {
        variables: {
          query,
          first,
          // Unset, `products` defaults to sorting by internal id — a fixed
          // order with no relation to the conversation, which made every
          // generic "what do you sell" browse return the exact same first few
          // SKUs every time. Newest-first at least varies as the catalog
          // changes and biases toward what the merchant is actively selling.
          sortKey: byRelevance ? "RELEVANCE" : "UPDATED_AT",
          reverse: !byRelevance,
        },
      },
    );
    const json = await response.json();
    return json?.data?.products?.nodes ?? [];
  };

  // onlineStoreUrl is null whenever a product isn't published to the
  // classic "Online Store" sales channel specifically — which
  // several real stores' catalogs never populate even for products
  // the theme itself renders fine — so it can't be trusted alone.
  // /products/<handle> is the same relative-path fallback
  // fetchFeaturedProducts() already relies on client-side, and
  // resolves correctly since the widget only ever runs embedded on
  // the storefront it's searching. See buildProductUrl for the
  // headless-storefront override.
  const toProductCard = (p: Record<string, unknown>) => ({
    title: p.title,
    handle: p.handle,
    url: buildProductUrl(p, catalogSync, shopperOrigin),
    price: (p.priceRangeV2 as { minVariantPrice?: unknown } | undefined)
      ?.minVariantPrice,
    image: (p.featuredImage as { url?: unknown } | undefined)?.url,
    inStock: ((p.totalInventory as number) ?? 0) > 0,
    productType: p.productType || null,
    description: p.description
      ? String(p.description).slice(0, MAX_PRODUCT_DESCRIPTION_CHARS)
      : null,
    // Variant-level availability, so the assistant can say "size M is
    // sold out but L and XL are in" instead of only knowing whether
    // the product as a whole has any stock at all. Omitted for
    // single-variant products, where it's just noise in the prompt.
    variants: summarizeVariants(p.variants),
  });

  // The model sometimes recommends a product from the catalogue overview or an
  // earlier turn without searching again, which would leave the reply with no
  // card. So any product the reply links to (or opens) is looked up here.
  const productCardsFor = async (fullText: string) => {
    const found = (lastProductResults ?? []) as { handle?: unknown }[];
    const known = new Set(found.map((p) => p.handle));
    const missing = productHandlesIn(`${fullText} ${navigateTarget?.url ?? ""}`)
      .filter((handle) => !known.has(handle))
      .slice(0, 3);
    if (missing.length === 0) return lastProductResults;

    try {
      const nodes = await fetchProducts(
        `status:active AND (${missing.map((h) => `handle:${h}`).join(" OR ")})`,
        25,
      );
      const extra = nodes
        .filter((p) => missing.includes(String(p.handle)))
        .filter(
          (p) =>
            allowedCollectionGids.size === 0 ||
            (
              (p.collections as { nodes?: { id: string }[] } | undefined)
                ?.nodes ?? []
            ).some((c) => allowedCollectionGids.has(c.id)),
        )
        .map(toProductCard);
      return extra.length > 0 ? [...extra, ...found] : lastProductResults;
    } catch {
      // A card is an extra; a failed lookup must not break the reply.
      return lastProductResults;
    }
  };

  const result = streamText({
    model,
    timeout,
    system,
    // A shopper's attached image comes through here as a bare url inside a
    // plain-string user message (see ATTACHMENT_IMAGE_URL_REGEX above) —
    // `messages` itself stays plain strings throughout (it's also used for
    // DB persistence and knowledge-query logging), so the multimodal
    // conversion only happens on the derived copy handed to the model.
    messages: modelMessages,
    stopWhen: stepCountIs(MAX_REPLY_STEPS),
    prepareStep: reserveLastStepForText,
    onError,
    onFinish: saveReply,
    tools: {
      searchProducts: tool({
        description:
          "Search or browse this store's products. Pass specific keywords (e.g. 'blue running shoes') when the shopper names something particular. Leave the query empty when they're just browsing or ask something generic like 'what do you sell' — this returns a sample of available products instead of an empty result. When the shopper names several products or models, pass each one as its own entry in queries; never join two names into one entry. Call this at most once per reply — decide on the right query up front rather than browsing broadly and then calling again to narrow down; the shopper only ever sees the results from your most recent call, so a second call silently replaces the first and can leave your reply describing a product that's no longer shown. Never invent products that don't come from this tool.",
        inputSchema: z.object({
          queries: z
            .array(z.string())
            .optional()
            .describe(
              "One entry per product or thing to search for, e.g. ['Vela', 'Lyra'] or ['blue running shoes']. Omit this entirely for generic browsing questions.",
            ),
        }),
        execute: async ({ queries }) => {
          const terms = searchTerms(queries);
          const step = {
            id: "search",
            label: terms.length
              ? `Searching products for ${terms.map((t) => `“${t}”`).join(", ")}`
              : "Browsing products",
          };
          status.emit(step);
          const search = async (keyword: string | undefined) => {
            // See buildProductQuery/collectionGidSet above: keyword +
            // collection scope can't both go in the query string at once, so
            // that combination fetches a wider candidate pool by keyword
            // alone and filters to the allowed collections here instead.
            const usesCodeSideCollectionFilter =
              Boolean(keyword) && allowedCollectionGids.size > 0;
            // A collection_id OR-group in the query string (browsing with a
            // collection scope, no keyword) returns one row per *matching
            // collection*, not per product — a product in several allowed
            // collections shows up several times before any other product
            // does, which with a plain first:5 confirmed live-testing as
            // "only Mira" ever getting recommended. Both this and the
            // code-side-filtered branch above widen the candidate pool and
            // rely on the handle-based dedupe in searchEachTerm to compensate.
            const queryHasCollectionGroup =
              !usesCodeSideCollectionFilter && Boolean(collectionFilter);

            const found = await fetchProducts(
              usesCodeSideCollectionFilter
                ? keyword!
                : buildProductQuery(keyword, collectionFilter),
              usesCodeSideCollectionFilter || queryHasCollectionGroup ? 25 : 5,
              Boolean(keyword),
            );
            if (!usesCodeSideCollectionFilter) return found;
            return found.filter((p: Record<string, unknown>) =>
              (
                (p.collections as { nodes?: { id: string }[] } | undefined)
                  ?.nodes ?? []
              ).some((c) => allowedCollectionGids.has(c.id)),
            );
          };
          const products = await searchEachTerm(terms, search);

          const mapped = products.map(toProductCard);

          lastProductResults = mapped.length > 0 ? mapped : null;
          status.emit({
            ...step,
            images: mapped
              .map((product) => product.image)
              .filter((image): image is string => typeof image === "string")
              .slice(0, 5),
          });

          return { products: mapped };
        },
      }),
      lookupOrder: tool({
        description:
          "Look up the status, fulfillment, and tracking info for one of this shopper's own orders by order number (e.g. '1001' or '#1001'). Only returns a result if the order's contact details match this conversation's contact on file — never claims to find an order otherwise.",
        inputSchema: z.object({
          orderNumber: z
            .string()
            .describe(
              "The order number the shopper gave you, digits only or with a leading #",
            ),
        }),
        execute: async ({ orderNumber }) => {
          status.emit({ id: "order", label: "Checking your order" });
          const name = normalizeOrderNumber(orderNumber);
          if (!name) {
            return { found: false, reason: "invalid_order_number" };
          }

          const response = await admin.graphql(
            `#graphql
              query LookupOrder($query: String!) {
                orders(first: 1, query: $query) {
                  nodes {
                    name
                    displayFulfillmentStatus
                    displayFinancialStatus
                    createdAt
                    customer {
                      email
                      phone
                    }
                    shippingAddress {
                      phone
                    }
                    totalPriceSet {
                      shopMoney {
                        amount
                        currencyCode
                      }
                    }
                    fulfillments(first: 5) {
                      trackingInfo {
                        number
                        url
                        company
                      }
                    }
                    lineItems(first: 10) {
                      nodes {
                        title
                        quantity
                      }
                    }
                  }
                }
              }`,
            { variables: { query: `name:${name}` } },
          );
          const json = await response.json();
          const order = json?.data?.orders?.nodes?.[0];

          if (!order) {
            return { found: false, reason: "not_found" };
          }

          const conversationEmail =
            conversationContact?.customerEmail?.toLowerCase() ?? "";
          const conversationPhone = normalizePhone(
            conversationContact?.customerPhone,
          );

          const orderEmail = String(order.customer?.email ?? "").toLowerCase();
          const orderPhone = normalizePhone(
            order.customer?.phone ?? order.shippingAddress?.phone,
          );

          const emailMatches =
            conversationEmail && orderEmail && conversationEmail === orderEmail;
          const phoneMatches =
            conversationPhone && orderPhone && conversationPhone === orderPhone;

          if (!emailMatches && !phoneMatches) {
            return { found: false, reason: "verification_failed" };
          }

          return {
            found: true,
            order: {
              name: order.name,
              fulfillmentStatus: order.displayFulfillmentStatus,
              financialStatus: order.displayFinancialStatus,
              placedAt: order.createdAt,
              total: order.totalPriceSet?.shopMoney,
              tracking: (order.fulfillments ?? []).flatMap(
                (f: Record<string, unknown>) => f.trackingInfo ?? [],
              ),
              items: (order.lineItems?.nodes ?? []).map(
                (li: Record<string, unknown>) => ({
                  title: li.title,
                  quantity: li.quantity,
                }),
              ),
            },
          };
        },
      }),
      getPurchaseHistory: tool({
        description:
          "Get this shopper's past orders (product titles they've bought before) to personalize a recommendation. Only works if they gave an email when starting the chat.",
        inputSchema: z.object({}),
        execute: async () => {
          status.emit({ id: "history", label: "Looking at your past orders" });
          const email = conversationContact?.customerEmail;
          if (!email) {
            return { available: false, reason: "no_email_on_file" };
          }

          const response = await admin.graphql(
            `#graphql
              query PastOrders($query: String!) {
                orders(first: 5, sortKey: CREATED_AT, reverse: true, query: $query) {
                  nodes {
                    createdAt
                    lineItems(first: 10) {
                      nodes {
                        title
                      }
                    }
                  }
                }
              }`,
            { variables: { query: `email:"${email.replace(/"/g, "")}"` } },
          );
          const json = await response.json();
          const orders = json?.data?.orders?.nodes ?? [];

          return {
            available: true,
            pastPurchases: orders.flatMap((o: Record<string, unknown>) =>
              (
                (o.lineItems as { nodes?: unknown[] } | undefined)?.nodes ?? []
              ).map((li) => (li as Record<string, unknown>).title),
            ),
          };
        },
      }),
      requestHumanHandoff: tool({
        description:
          "Flag this conversation so a staff member follows up, because the shopper asked for a human. Call this once when they first ask.",
        inputSchema: z.object({
          reason: z
            .string()
            .optional()
            .describe(
              "Short note on why they want a human, e.g. 'wants a refund'",
            ),
        }),
        execute: async ({ reason }) => {
          handoffRequested = true;
          status.emit({ id: "handoff", label: "Contacting the team" });

          await prisma.conversation.update({
            where: {
              shop_conversationId: { shop: session.shop, conversationId },
            },
            data: { needsHuman: true, needsHumanRequestedAt: new Date() },
          });

          notifyHandoffRequested({
            shop: session.shop,
            conversationId,
            customerName: conversationRecord?.customerName ?? "A shopper",
            reason: reason ?? null,
          });

          return { requested: true, reason: reason ?? null };
        },
      }),
      navigateToProduct: tool({
        description:
          "Send the shopper's browser to a specific product's page. Call this only when there's ONE clear product they're asking about or you're confidently recommending — never when presenting a list of several options to browse. Use the exact url (and title, if you have it) from a prior searchProducts result.",
        inputSchema: z.object({
          url: z
            .string()
            .describe(
              "The product's storefront url, exactly as returned by searchProducts",
            ),
          title: z
            .string()
            .optional()
            .describe("The product's title, for reference only"),
        }),
        execute: async ({ url, title }) => {
          if (!url) {
            return { navigated: false, reason: "missing_url" };
          }
          navigateTarget = { url, title: title ?? null };
          status.emit({
            id: "navigate",
            label: title ? `Opening ${title}` : "Opening the product page",
          });
          return { navigated: true };
        },
      }),
    },
  });

  const textStream = ensureTextReply(
    result.textStream,
    () =>
      streamText({
        model,
        timeout,
        system: `${system}\n\n${writeReplyInstruction(
          lastProductResults,
          navigateTarget?.url ?? null,
        )}`,
        messages: modelMessages,
        onError,
        onFinish: saveReply,
      }).textStream,
    AI_UNAVAILABLE_MESSAGE,
  );

  return textStreamWithProductCardsAndNavigation(
    { textStream },
    productCardsFor,
    () => navigateTarget,
    { "X-Conversation-Id": conversationId, ...corsHeaders(corsOrigin) },
    async (error) => {
      await recordAiFailure(session.shop, error, usesOwnKey).catch(() => {});
      return AI_UNAVAILABLE_MESSAGE;
    },
    () => handoffRequested,
    status,
  );
};
