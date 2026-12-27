(function () {
  var root = document.getElementById("ai-chat-widget-root");
  if (!root) return;

  var chatEndpoint = root.dataset.chatEndpoint;
  var settingsEndpoint = root.dataset.settingsEndpoint;
  var messagesEndpoint = root.dataset.messagesEndpoint;
  var historyEndpoint = root.dataset.historyEndpoint;
  var uploadEndpoint = root.dataset.uploadEndpoint;

  function parseBlockSettings() {
    try {
      return root.dataset.blockSettings
        ? JSON.parse(root.dataset.blockSettings)
        : {};
    } catch (err) {
      return {};
    }
  }

  var blockSettings = parseBlockSettings();

  // On the Online Store the endpoints above are same-origin, so the chat POST
  // is a plain JSON request. On a headless storefront (Hydrogen/Oxygen or a
  // custom build) the widget is embedded by hand and the endpoints point at
  // the shop's own domain, which makes every call cross-origin — and an
  // "application/json" POST is not CORS-safelisted, so the browser would fire
  // a preflight OPTIONS. Shopify doesn't document the app proxy forwarding
  // OPTIONS, so rather than depend on it, cross-origin sends use the
  // safelisted "text/plain" instead: Request.json() on the server parses the
  // body regardless of content type, and no preflight is ever needed.
  function isCrossOrigin(endpoint) {
    try {
      return (
        new URL(endpoint, window.location.href).origin !==
        window.location.origin
      );
    } catch (err) {
      return false;
    }
  }

  var chatContentType = isCrossOrigin(chatEndpoint)
    ? "text/plain;charset=UTF-8"
    : "application/json";

  // Values the theme-editor block schema always populates (its own
  // "default"), so a block setting only counts as an intentional merchant
  // override when it differs from these — otherwise every shop would get
  // the theme-editor defaults even when the merchant never opened the
  // customizer for this block.
  var BLOCK_SETTING_DEFAULTS = {
    horizontalPosition: "right",
    verticalPosition: "lowest",
    borderRadius: 20,
  };

  function isOverridden(key, value) {
    if (value === null || value === undefined || value === "") return false;
    if (Object.prototype.hasOwnProperty.call(BLOCK_SETTING_DEFAULTS, key)) {
      return value !== BLOCK_SETTING_DEFAULTS[key];
    }
    return true;
  }

  // Merges theme-editor block settings on top of the admin-configured
  // WidgetSettings fetched from settingsEndpoint — block values only apply
  // when the merchant actually changed them away from the block schema's
  // own default (see isOverridden above), so an untouched block doesn't
  // silently mask the admin config.
  function mergeSettings(fetched, block) {
    var merged = {};
    for (var key in fetched) {
      if (Object.prototype.hasOwnProperty.call(fetched, key)) {
        merged[key] = fetched[key];
      }
    }

    if (isOverridden("primaryColor", block.primaryColor)) {
      merged.primaryColor = block.primaryColor;
    }
    if (isOverridden("iconUrl", block.iconUrl)) {
      merged.iconUrl = block.iconUrl;
    }
    if (isOverridden("headerTitle", block.headerTitle)) {
      merged.headerTitle = block.headerTitle;
    }
    if (isOverridden("greetingMessage", block.greetingMessage)) {
      merged.welcomeMessage = block.greetingMessage;
    }
    if (isOverridden("borderRadius", block.borderRadius)) {
      merged.borderRadiusPx = block.borderRadius;
    }

    merged.horizontalPosition = isOverridden(
      "horizontalPosition",
      block.horizontalPosition,
    )
      ? block.horizontalPosition
      : merged.position === "bottom-left"
        ? "left"
        : "right";
    merged.verticalPosition = isOverridden(
      "verticalPosition",
      block.verticalPosition,
    )
      ? block.verticalPosition
      : "lowest";
    // No separate "show featured products" toggle — the schema is capped at
    // 6 non-interactive settings by the platform, so this is inferred from
    // whether the merchant picked a collection.
    merged.featuredProductsCollectionHandle =
      block.featuredProductsCollectionHandle || null;
    merged.showFeaturedProducts = !!merged.featuredProductsCollectionHandle;

    return merged;
  }
  var history = [];
  var lastAgentMessageAt = new Date(0).toISOString();
  var agentPollTimer = null;
  var AGENT_POLL_INTERVAL_MS = 5000;
  // Shopify Files CDN url for an image the shopper has attached but not yet
  // sent — appended to the outgoing message as a bare url line (see
  // extractMedia) once they hit send.
  var pendingAttachmentUrl = null;
  var MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

  // The conversation id and the shopper's contact details persist for a week
  // in localStorage, so a shopper who closes the tab can come back later on
  // the same device and continue the same thread (restoreHistory reloads it,
  // and agent replies sent meanwhile come back with it). Each value is
  // stored as { v, exp }; the expiry slides forward every time it is read,
  // so an active shopper never loses their chat mid-week. Values written to
  // sessionStorage by an older widget version are adopted once. Storage can
  // throw (private browsing, blocked cookies) — then the value lives in
  // memory for this page only, which is what every caller already tolerated.
  var PERSIST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  var memoryStore = {};

  function readPersisted(key) {
    try {
      var raw = window.localStorage.getItem(key);
      if (raw) {
        var entry = JSON.parse(raw);
        if (entry && typeof entry.exp === "number" && entry.exp > Date.now()) {
          writePersisted(key, entry.v);
          return entry.v;
        }
        window.localStorage.removeItem(key);
      }
      var legacy = window.sessionStorage.getItem(key);
      if (legacy) {
        window.sessionStorage.removeItem(key);
        writePersisted(key, legacy);
        return legacy;
      }
      return null;
    } catch (err) {
      return Object.prototype.hasOwnProperty.call(memoryStore, key)
        ? memoryStore[key]
        : null;
    }
  }

  function writePersisted(key, value) {
    memoryStore[key] = value;
    try {
      window.localStorage.setItem(
        key,
        JSON.stringify({ v: value, exp: Date.now() + PERSIST_TTL_MS }),
      );
    } catch (err) {
      // localStorage unavailable (e.g. private browsing) — memory only.
    }
  }

  function removePersisted(key) {
    delete memoryStore[key];
    try {
      window.localStorage.removeItem(key);
      window.sessionStorage.removeItem(key);
    } catch (err) {
      // Storage unavailable — nothing persisted to remove.
    }
  }

  // Resume link from the "agent replied" email (see buildResumeUrl in
  // conversation-handoff.server.ts): ?aicw=open&rt=<token> opens the panel
  // and, once the server accepts the token with the shopper's email,
  // switches to that conversation. The params are stripped from the address
  // bar right away so a reload or a shared link doesn't reapply them. The
  // token is random base64url; anything else is ignored.
  var RESUME_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

  function readResumeLink() {
    try {
      var url = new URL(window.location.href);
      if (url.searchParams.get("aicw") !== "open") return null;
      var token = url.searchParams.get("rt");
      url.searchParams.delete("aicw");
      url.searchParams.delete("rt");
      window.history.replaceState(window.history.state, "", url.toString());
      return token && RESUME_TOKEN_PATTERN.test(token) ? token : "";
    } catch (err) {
      return null;
    }
  }

  // null = no resume link; "" = link without a usable token (just open the chat).
  // Not adopted yet: a link alone must never bind this browser to a
  // conversation, or anyone could forward their own resume link and read
  // what the recipient types next. claimResumedConversation (below) adopts
  // it only once the server confirms the shopper's email matches it.
  var resumeToken = readResumeLink();

  function getConversationId() {
    var id = readPersisted("aicw-conversation-id");
    if (!id) {
      id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now());
      writePersisted("aicw-conversation-id", id);
    }
    return id;
  }

  var conversationId = getConversationId();

  function getStoredContact() {
    var value = readPersisted("aicw-contact");
    if (!value) return null;
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch (err) {
        return null;
      }
    }
    return value;
  }

  function storeContact(value) {
    writePersisted("aicw-contact", value);
  }

  var contact = getStoredContact();

  // Persists whether the panel was open across a page navigation (e.g. the
  // assistant sending the shopper to a product page — see navigateToProduct
  // handling below), so the chat reopens with its history restored instead
  // of the shopper losing the conversation to a full page load.
  function getStoredOpenState() {
    try {
      return window.sessionStorage.getItem("aicw-open") === "1";
    } catch (err) {
      return false;
    }
  }

  function storeOpenState(isOpen) {
    try {
      if (isOpen) {
        window.sessionStorage.setItem("aicw-open", "1");
      } else {
        window.sessionStorage.removeItem("aicw-open");
      }
    } catch (err) {
      // sessionStorage unavailable (e.g. private browsing) — ignore.
    }
  }

  function contrastColor(hex) {
    var value = (hex || "").replace("#", "");
    if (value.length === 3) {
      value = value
        .split("")
        .map(function (c) {
          return c + c;
        })
        .join("");
    }
    if (value.length !== 6) return "#ffffff";
    var r = parseInt(value.substring(0, 2), 16);
    var g = parseInt(value.substring(2, 4), 16);
    var b = parseInt(value.substring(4, 6), 16);
    var luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.6 ? "#111111" : "#ffffff";
  }

  function escapeHtml(value) {
    var div = document.createElement("div");
    div.textContent = value;
    return div.innerHTML;
  }

  function bubbleIcon(settings) {
    if (settings && settings.iconUrl) {
      return (
        '<img class="aicw-bubble-icon" src="' +
        escapeHtml(settings.iconUrl) +
        '" alt="" />'
      );
    }
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M4 4h16v12H7l-3 3V4z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>' +
      "</svg>"
    );
  }

  function downArrowIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M12 4v14m0 0l-6-6m6 6l6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg>"
    );
  }

  function upArrowIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M12 19V5m0 0l-6 6m6-6l6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg>"
    );
  }

  function plusIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
      "</svg>"
    );
  }

  function refreshIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M20 11a8 8 0 10-2.34 5.66M20 5v6h-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg>"
    );
  }

  function closeIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
      "</svg>"
    );
  }

  function emptyChatIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M4 4h16v12H7l-3 3V4z" stroke="currentColor" stroke-width="1.75" stroke-dasharray="3 3" stroke-linejoin="round"/>' +
      "</svg>"
    );
  }

  // Used by the "a team member has joined" handoff-status badge — see
  // renderHandoffStatus below.
  function checkCircleIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.75"/>' +
      '<path d="M8.5 12.5l2.25 2.25L15.5 10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg>"
    );
  }

  function greetingForNow() {
    var hour = new Date().getHours();
    if (hour < 12) return "Morning";
    if (hour < 18) return "Afternoon";
    return "Evening";
  }

  function init(settings) {
    if (!settings || settings.enabled === false) return;

    // The host page may have replaced our div while settings were loading
    // (see keepMounted below).
    root = document.getElementById("ai-chat-widget-root") || root;

    var horizontalPosition = settings.horizontalPosition || "right";
    var verticalPosition = settings.verticalPosition || "lowest";
    root.classList.add("aicw-h-" + horizontalPosition);
    root.classList.add("aicw-v-" + verticalPosition);

    var primaryColor = settings.primaryColor || "#1a1a1a";
    var contrast = contrastColor(primaryColor);
    if (settings.invertActivatorColors) {
      root.style.setProperty("--aicw-activator-color", contrast);
      root.style.setProperty("--aicw-activator-color-contrast", primaryColor);
    } else {
      root.style.setProperty("--aicw-activator-color", primaryColor);
      root.style.setProperty("--aicw-activator-color-contrast", contrast);
    }
    root.style.setProperty("--aicw-color", primaryColor);
    root.style.setProperty("--aicw-color-contrast", contrast);
    root.style.setProperty(
      "--aicw-radius",
      settings.borderRadiusPx != null
        ? settings.borderRadiusPx + "px"
        : settings.cornerStyle === "square"
          ? "8px"
          : "20px",
    );
    if (!settings.inheritThemeTypography && settings.fontSize) {
      root.style.setProperty("--aicw-font-size", settings.fontSize + "px");
    }

    var activatorLabelHtml = settings.activatorLabel
      ? '<span class="aicw-bubble-label">' +
        escapeHtml(settings.activatorLabel) +
        "</span>"
      : "";

    // Guided workflows (see app/workflows.ts): merchant-defined topics that
    // walk the shopper through preconfigured questions toward a product
    // recommendation. Rendered as buttons inside the empty state — additive
    // to it, not a replacement, so free-form typing stays available even
    // when workflows exist.
    var workflows = Array.isArray(settings.workflows) ? settings.workflows : [];
    var topicsHtml =
      workflows.length > 0
        ? '<div class="aicw-topics">' +
          workflows
            .map(function (w) {
              return (
                '<button type="button" class="aicw-topic-button" data-workflow-id="' +
                escapeHtml(String(w.id)) +
                '">' +
                '<span class="aicw-topic-label">' +
                escapeHtml(String(w.topicLabel || "")) +
                "</span>" +
                (w.description
                  ? '<span class="aicw-topic-description">' +
                    escapeHtml(String(w.description)) +
                    "</span>"
                  : "") +
                "</button>"
              );
            })
            .join("") +
          "</div>"
        : "";

    root.innerHTML =
      '<button type="button" class="aicw-bubble' +
      (settings.activatorLabel ? " aicw-bubble-labeled" : "") +
      '" aria-label="Open chat">' +
      bubbleIcon(settings) +
      activatorLabelHtml +
      "</button>" +
      '<div class="aicw-panel' +
      (contact ? "" : " aicw-show-gate") +
      '">' +
      '<div class="aicw-header">' +
      '<div class="aicw-header-titles">' +
      '<p class="aicw-header-title">' +
      escapeHtml(settings.headerTitle || "Chat with us") +
      "</p>" +
      '<p class="aicw-header-subtitle">' +
      escapeHtml(settings.welcomeMessage || "How can I help you today?") +
      "</p>" +
      "</div>" +
      '<div class="aicw-header-actions">' +
      '<button type="button" class="aicw-icon-button aicw-reset" aria-label="Reset conversation" title="Reset conversation">' +
      refreshIcon() +
      "</button>" +
      '<button type="button" class="aicw-icon-button aicw-close" aria-label="Close chat">' +
      closeIcon() +
      "</button>" +
      "</div>" +
      "</div>" +
      (settings.showFeaturedProducts
        ? '<div class="aicw-featured-products" hidden></div>'
        : "") +
      '<form class="aicw-gate">' +
      '<p class="aicw-gate-intro">Tell us a bit about you to start chatting.</p>' +
      '<label class="aicw-field"><span>Name</span>' +
      '<input type="text" class="aicw-gate-name" autocomplete="name" required /></label>' +
      '<label class="aicw-field"><span>Email</span>' +
      '<input type="email" class="aicw-gate-email" autocomplete="email" required /></label>' +
      '<label class="aicw-field"><span>Phone (optional)</span>' +
      '<input type="tel" class="aicw-gate-phone" autocomplete="tel" /></label>' +
      '<p class="aicw-gate-error" hidden></p>' +
      '<button type="submit" class="aicw-gate-submit">Start chat</button>' +
      "</form>" +
      '<div class="aicw-viewport" role="region" aria-label="Chat messages">' +
      '<div class="aicw-empty-state">' +
      '<div class="aicw-empty-icon">' +
      emptyChatIcon() +
      "</div>" +
      '<p class="aicw-empty-title">' +
      greetingForNow() +
      "!</p>" +
      '<p class="aicw-empty-subtitle">Ask a question below to get started.</p>' +
      topicsHtml +
      "</div>" +
      '<div class="aicw-messages" role="log" aria-live="polite"></div>' +
      '<button type="button" class="aicw-scroll-bottom" aria-label="Scroll to latest messages" hidden>' +
      downArrowIcon() +
      "</button>" +
      "</div>" +
      '<div class="aicw-attachment-preview" hidden>' +
      '<img class="aicw-attachment-thumb" alt="" />' +
      '<span class="aicw-attachment-error" hidden></span>' +
      '<button type="button" class="aicw-attachment-remove" aria-label="Remove attachment">' +
      closeIcon() +
      "</button>" +
      "</div>" +
      '<div class="aicw-handoff-status" role="status" hidden></div>' +
      '<form class="aicw-form">' +
      '<input type="file" class="aicw-attach-input" accept="image/*" hidden />' +
      '<button type="button" class="aicw-icon-button aicw-attach" aria-label="Attach an image" title="Attach an image">' +
      plusIcon() +
      "</button>" +
      '<textarea class="aicw-input" rows="1" placeholder="Type a message..."></textarea>' +
      '<button type="submit" class="aicw-send" aria-label="Send message">' +
      upArrowIcon() +
      "</button>" +
      "</form>" +
      "</div>";

    var bubble = root.querySelector(".aicw-bubble");
    var closeBtn = root.querySelector(".aicw-close");
    var resetBtn = root.querySelector(".aicw-reset");
    var panelEl = root.querySelector(".aicw-panel");
    var gateForm = root.querySelector(".aicw-gate");
    var gateName = root.querySelector(".aicw-gate-name");
    var gateEmail = root.querySelector(".aicw-gate-email");
    var gatePhone = root.querySelector(".aicw-gate-phone");
    var gateError = root.querySelector(".aicw-gate-error");
    var viewport = root.querySelector(".aicw-viewport");
    var emptyState = root.querySelector(".aicw-empty-state");
    var topicsEl = root.querySelector(".aicw-topics");
    var messagesEl = root.querySelector(".aicw-messages");
    var scrollBottomBtn = root.querySelector(".aicw-scroll-bottom");
    var form = root.querySelector(".aicw-form");
    var input = root.querySelector(".aicw-input");
    var sendBtn = root.querySelector(".aicw-send");
    var attachBtn = root.querySelector(".aicw-attach");
    var attachInput = root.querySelector(".aicw-attach-input");
    var attachmentPreviewEl = root.querySelector(".aicw-attachment-preview");
    var attachmentThumbEl = root.querySelector(".aicw-attachment-thumb");
    var attachmentErrorEl = root.querySelector(".aicw-attachment-error");
    var attachmentRemoveBtn = root.querySelector(".aicw-attachment-remove");
    var featuredProductsEl = root.querySelector(".aicw-featured-products");
    var featuredProductsHasProducts = false;
    var handoffStatusEl = root.querySelector(".aicw-handoff-status");
    // "none" | "waiting" | "joined" — see renderHandoffStatus below. Kept so
    // a poll reporting aiPaused:false while we're still "waiting" (the usual
    // case, before a human has actually replied) doesn't flicker the banner
    // back to hidden between the sentinel setting it and the next poll
    // confirming it.
    var handoffStatus = "none";

    if (!uploadEndpoint) {
      attachBtn.disabled = true;
      attachBtn.setAttribute("aria-label", "Attachments not available");
      attachBtn.title = "Attachments not available";
    }

    function updateEmptyState() {
      // Keyed off the rendered messages, not `history` — startWorkflow()
      // appends the first assistant bubble to messagesEl before it's pushed
      // into `history` (that only happens once the stream finishes), so a
      // history-based check re-hid messagesEl out from under it.
      var hasMessages = messagesEl.children.length > 0;
      emptyState.hidden = hasMessages;
      messagesEl.hidden = !hasMessages;
      resetBtn.disabled = !hasMessages;
      // The featured-products strip is a browsing aid for an empty chat —
      // once a conversation is under way it just eats into the visible
      // message area, so it hides for the rest of the conversation. It
      // reappears after a reset (updateEmptyState runs there too, and
      // resetBtn's handler clears history first).
      if (featuredProductsEl && featuredProductsHasProducts) {
        featuredProductsEl.hidden = hasMessages;
      }
    }

    updateEmptyState();
    fetchFeaturedProducts();

    // A page reload keeps the same conversationId (localStorage) and the
    // backend already has every message, but the rendered chat + in-memory
    // `history` used for AI context were never persisted client-side — so
    // without this, reloading mid-chat silently looked like it started over.
    // Agent replies arrive two ways: restoreHistory (everything so far) and
    // the poll (anything newer than lastAgentMessageAt). Until the history
    // has loaded, lastAgentMessageAt is still the epoch, so a poll would
    // return every agent reply and the history would render them again —
    // seen on the resume-link and reopen paths, which start both at once.
    // Polls wait for historyReady instead.
    var historyLoaded = true;
    var historyReady = Promise.resolve();

    function restoreHistory() {
      if (!historyEndpoint || !contact) return historyReady;
      historyLoaded = false;
      historyReady = fetch(
        historyEndpoint +
          "?conversationId=" +
          encodeURIComponent(conversationId),
      )
        .then(function (res) {
          return res.ok ? res.json() : null;
        })
        .then(function (data) {
          var incoming = (data && data.messages) || [];
          var savedCards = readSavedCards();
          incoming.forEach(function (m) {
            if (m.role === "user" || m.role === "assistant") {
              appendMessage(m.role, m.content);
              if (m.role === "assistant") {
                restoreCards(savedCards, m.content);
              }
              history.push({ role: m.role, content: m.content });
            } else if (m.role === "agent") {
              appendMessage("agent", m.content);
              history.push({ role: "assistant", content: m.content });
              lastAgentMessageAt = m.createdAt;
            }
          });
        })
        .catch(function () {})
        .then(function () {
          historyLoaded = true;
        });
      return historyReady;
    }

    // The server stores only a reply's text, so its product cards are kept
    // here. Without this they vanish as soon as the assistant opens a product
    // page (or the shopper reloads) and the history is rendered again.
    function readSavedCards() {
      var saved = readPersisted("aicw-product-cards");
      return saved && saved.id === conversationId ? saved.list.slice() : [];
    }

    function saveCards(text, products) {
      var list = readSavedCards();
      list.push({ text: text.trim(), products: products });
      writePersisted("aicw-product-cards", {
        id: conversationId,
        list: list.slice(-10),
      });
    }

    // The stored message can be just the tail of what was streamed (the text
    // written after the last tool call), hence the suffix match.
    function restoreCards(savedCards, content) {
      var text = String(content || "").trim();
      if (!text) return;
      for (var i = 0; i < savedCards.length; i++) {
        if (savedCards[i].text.slice(-text.length) === text) {
          appendProductCards(savedCards.splice(i, 1)[0].products);
          return;
        }
      }
    }

    // A sibling of the message bubble, not a child of it — so it can span the
    // full width of .aicw-messages instead of being capped by the bubble's
    // 85% max-width and padding.
    function appendProductCards(products) {
      var productsEl = document.createElement("div");
      productsEl.className = "aicw-product-message";
      renderProductCards(productsEl, products);
      messagesEl.appendChild(productsEl);
      if (isFollowing) scrollToBottom(false);
    }

    // Asks the backend whether `email` is the one this conversation was
    // started with; adopts the linked conversation only if so. Resolves to
    // whether it was adopted. Any failure keeps the current conversation.
    function claimResumedConversation(email) {
      if (!resumeToken || !messagesEndpoint) {
        return Promise.resolve(false);
      }
      var token = resumeToken;
      resumeToken = "";
      return fetch(messagesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          event: "resume",
          // Lets the browser that already holds this conversation keep its id;
          // any other one is given a new id (see claimResumeToken).
          conversationId: conversationId,
          token: token,
          email: email,
        }),
      })
        .then(function (res) {
          return res.ok ? res.json() : null;
        })
        .then(function (data) {
          if (!data || data.ok !== true || typeof data.conversationId !== "string") {
            return false;
          }
          writePersisted("aicw-conversation-id", data.conversationId);
          conversationId = data.conversationId;
          lastAgentMessageAt = new Date(0).toISOString();
          return true;
        })
        .catch(function () {
          return false;
        });
    }

    if (resumeToken && contact) {
      historyLoaded = false;
      historyReady = claimResumedConversation(contact.email).then(function () {
        return restoreHistory();
      });
    } else {
      restoreHistory();
    }

    // Reopen the panel after a same-tab navigation the assistant triggered
    // (see extracted.navigateTarget below) — sessionStorage survives a full
    // page load, so the shopper lands back in the same conversation instead
    // of having to reopen the bubble themselves.
    if (contact && getStoredOpenState()) {
      root.classList.add("aicw-open");
      input.focus();
      startAgentPolling();
    }

    // Arrived from the "agent replied" email's resume link (see
    // readResumeLink above): open the panel on that conversation. Without
    // stored contact details (another device or browser) the gate shows
    // first; its submit then reloads the thread via restoreHistory.
    if (resumeToken !== null && !root.classList.contains("aicw-open")) {
      root.classList.add("aicw-open");
      storeOpenState(true);
      if (contact) {
        input.focus();
        startAgentPolling();
      } else {
        gateName.focus();
      }
    }

    // ---- Proactive messages ------------------------------------------
    //
    // Merchant-configured rules the browser evaluates by itself, from signals
    // already on the page. Deliberately client-side only: the teaser is never
    // written to the transcript and never sent to the model, so a proactive
    // message can't manufacture a conversation the merchant then finds in
    // Activity with no shopper in it.
    var PROACTIVE_COOLDOWN_KEY = "aicw-proactive-cooldown";
    var PROACTIVE_COOLDOWN_MS = 60000;
    var PROACTIVE_VISITS_KEY = "aicw-visits";
    var PROACTIVE_DAY_MS = 24 * 60 * 60 * 1000;
    var headerSubtitle = root.querySelector(".aicw-header-subtitle");
    var activeProactiveRuleId = null;
    var activePeekEl = null;
    var proactiveFired = false;
    var proactiveTimers = [];
    var proactiveCleanups = [];

    // sessionStorage/localStorage both throw in private browsing — same
    // reasoning as getStoredOpenState above.
    function readStore(store, key) {
      try {
        return window[store].getItem(key);
      } catch (err) {
        return null;
      }
    }

    function writeStore(store, key, value) {
      try {
        window[store].setItem(key, value);
      } catch (err) {
        // Storage unavailable — the rule just shows again next time.
      }
    }

    function proactiveStoreFor(frequency) {
      return frequency === "once_per_session"
        ? "sessionStorage"
        : "localStorage";
    }

    function proactiveAlreadyShown(rule) {
      var raw = readStore(
        proactiveStoreFor(rule.frequency),
        "aicw-proactive-" + rule.id,
      );
      if (!raw) return false;
      if (rule.frequency !== "once_per_day") return true;
      var shownAt = parseInt(raw, 10);
      if (!shownAt) return false;
      return Date.now() - shownAt < PROACTIVE_DAY_MS;
    }

    // Checked before /collections/ so that /collections/x/products/y — a
    // product page reached through a collection — isn't mistaken for one.
    function currentPageScope() {
      var path = window.location.pathname.replace(/\/+$/, "");
      if (path.indexOf("/products/") !== -1) return "product";
      if (path.indexOf("/collections/") !== -1) return "collection";
      if (/\/cart$/.test(path)) return "cart";
      if (path === "") return "home";
      return "other";
    }

    function matchesAudience(rule) {
      var audience = rule.audience || {};
      var scope = audience.pages || "any";
      if (scope !== "any" && scope !== currentPageScope()) return false;

      var handles = audience.handles || [];
      if (!handles.length) return true;
      for (var i = 0; i < handles.length; i++) {
        if (window.location.pathname.indexOf("/" + handles[i]) !== -1)
          return true;
      }
      return false;
    }

    function teardownProactive() {
      for (var i = 0; i < proactiveTimers.length; i++) {
        clearTimeout(proactiveTimers[i]);
      }
      proactiveTimers = [];
      for (var j = 0; j < proactiveCleanups.length; j++) {
        proactiveCleanups[j]();
      }
      proactiveCleanups = [];
    }

    function dismissProactivePeek() {
      teardownProactive();
      if (activePeekEl && activePeekEl.parentNode) {
        activePeekEl.parentNode.removeChild(activePeekEl);
      }
      activePeekEl = null;
    }

    function showProactive(rule) {
      // One per page view, never over an open panel, and never once the
      // shopper is already talking to us.
      if (proactiveFired || contact) return;
      if (root.classList.contains("aicw-open")) return;

      proactiveFired = true;
      teardownProactive();
      writeStore(
        proactiveStoreFor(rule.frequency),
        "aicw-proactive-" + rule.id,
        String(Date.now()),
      );
      writeStore("sessionStorage", PROACTIVE_COOLDOWN_KEY, String(Date.now()));

      var peek = document.createElement("div");
      peek.className = "aicw-peek";

      var openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "aicw-peek-text";
      openBtn.textContent = rule.message;

      var dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "aicw-peek-dismiss";
      dismissBtn.setAttribute("aria-label", "Dismiss message");
      dismissBtn.innerHTML = closeIcon();

      peek.appendChild(openBtn);
      peek.appendChild(dismissBtn);
      root.appendChild(peek);
      activePeekEl = peek;

      requestAnimationFrame(function () {
        peek.classList.add("aicw-peek-in");
      });

      dismissBtn.addEventListener("click", function (event) {
        event.stopPropagation();
        dismissProactivePeek();
      });

      openBtn.addEventListener("click", function () {
        // Attribution only — the copy replaces the panel's welcome line and
        // is never pushed into `history`, so the model never sees words the
        // shopper didn't type.
        activeProactiveRuleId = rule.id;
        if (headerSubtitle) headerSubtitle.textContent = rule.message;
        dismissProactivePeek();
        bubble.click();
      });
    }

    function armProactive(rule) {
      var trigger = rule.trigger || {};

      if (trigger.type === "time_on_page") {
        proactiveTimers.push(
          setTimeout(
            function () {
              showProactive(rule);
            },
            (trigger.seconds || 15) * 1000,
          ),
        );
        return;
      }

      if (trigger.type === "exit_intent") {
        var onMouseOut = function (event) {
          // Only a pointer leaving through the top of the viewport reads as
          // "heading for the tab bar" — sideways exits are just cursor drift.
          if (event.clientY == null || event.clientY > 0) return;
          if (event.relatedTarget) return;
          showProactive(rule);
        };
        document.addEventListener("mouseout", onMouseOut);
        proactiveCleanups.push(function () {
          document.removeEventListener("mouseout", onMouseOut);
        });
        return;
      }

      if (trigger.type === "scroll_depth") {
        var onScroll = function () {
          var scrollable =
            document.documentElement.scrollHeight - window.innerHeight;
          if (scrollable <= 0) return;
          var percent = (window.scrollY / scrollable) * 100;
          if (percent >= (trigger.percent || 50)) showProactive(rule);
        };
        window.addEventListener("scroll", onScroll, { passive: true });
        proactiveCleanups.push(function () {
          window.removeEventListener("scroll", onScroll);
        });
        return;
      }

      if (trigger.type === "return_visit") {
        var visits = parseInt(
          readStore("localStorage", PROACTIVE_VISITS_KEY) || "0",
          10,
        );
        if (!(visits >= (trigger.minVisits || 2))) return;
        proactiveTimers.push(
          setTimeout(function () {
            showProactive(rule);
          }, 3000),
        );
        return;
      }

      if (trigger.type === "cart_value" || trigger.type === "cart_idle") {
        // /cart.js is Online Store only. On a headless storefront this fetch
        // fails and the rule simply never fires — the admin already hides
        // these triggers there, and this is the belt to that braces.
        fetch("/cart.js", { headers: { Accept: "application/json" } })
          .then(function (res) {
            return res.ok ? res.json() : null;
          })
          .then(function (cart) {
            if (!cart) return;
            if (trigger.type === "cart_value") {
              var subtotal = (cart.total_price || 0) / 100;
              if (subtotal < (trigger.minSubtotal || 0)) return;
              proactiveTimers.push(
                setTimeout(function () {
                  showProactive(rule);
                }, 2000),
              );
              return;
            }
            if (!(cart.item_count > 0)) return;
            proactiveTimers.push(
              setTimeout(
                function () {
                  showProactive(rule);
                },
                (trigger.seconds || 30) * 1000,
              ),
            );
          })
          .catch(function () {});
      }
    }

    function initProactive() {
      if (!settings.proactiveEnabled) return;
      var rules = Array.isArray(settings.proactiveRules)
        ? settings.proactiveRules
        : [];
      if (!rules.length) return;

      // A shopper who has passed the gate has already engaged. restoreHistory
      // is async, so `history` can still be empty here even mid-conversation —
      // `contact` is the signal that's true synchronously.
      if (contact) return;
      if (root.classList.contains("aicw-open")) return;

      var visits = parseInt(
        readStore("localStorage", PROACTIVE_VISITS_KEY) || "0",
        10,
      );
      writeStore(
        "localStorage",
        PROACTIVE_VISITS_KEY,
        String((visits > 0 ? visits : 0) + 1),
      );

      var lastShown = parseInt(
        readStore("sessionStorage", PROACTIVE_COOLDOWN_KEY) || "0",
        10,
      );
      if (lastShown > 0 && Date.now() - lastShown < PROACTIVE_COOLDOWN_MS)
        return;

      for (var i = 0; i < rules.length; i++) {
        var rule = rules[i];
        if (!matchesAudience(rule)) continue;
        if (proactiveAlreadyShown(rule)) continue;
        armProactive(rule);
      }
    }

    initProactive();

    // A one-off marker dropped into the message list itself (not just the
    // persistent status bar above the composer — see renderHandoffStatus)
    // the moment a human actually joins, so it reads the same way as a
    // normal system notification in any other chat product rather than
    // only being visible if the shopper happens to glance at the composer
    // area. Styled like the "joined" status bar for visual consistency.
    function appendSystemNotice(text) {
      var el = document.createElement("div");
      el.className = "aicw-system-notice";
      el.innerHTML =
        '<span class="aicw-system-notice-icon">' +
        checkCircleIcon() +
        "</span><span>" +
        escapeHtml(text) +
        "</span>";
      messagesEl.appendChild(el);
      updateEmptyState();
      if (isFollowing) scrollToBottom(false);
    }

    // Shown above the composer: a loader while a human has been asked for
    // but hasn't replied yet (requestHumanHandoff tool — see
    // apps.chat-widget.chat.tsx), then a badge once one actually takes over
    // and the AI stops answering (aiPaused — see
    // conversation-handoff.server.ts). "none" hides it entirely.
    function renderHandoffStatus(status) {
      handoffStatus = status;
      if (status === "none") {
        handoffStatusEl.hidden = true;
        handoffStatusEl.className = "aicw-handoff-status";
        handoffStatusEl.innerHTML = "";
        return;
      }

      handoffStatusEl.hidden = false;
      if (status === "waiting") {
        handoffStatusEl.className = "aicw-handoff-status aicw-handoff-waiting";
        handoffStatusEl.innerHTML =
          '<span class="aicw-typing">' +
          '<span class="aicw-typing-dot"></span>' +
          '<span class="aicw-typing-dot"></span>' +
          '<span class="aicw-typing-dot"></span>' +
          "</span>" +
          "<span>Connecting you with a team member…</span>";
      } else {
        handoffStatusEl.className = "aicw-handoff-status aicw-handoff-joined";
        handoffStatusEl.innerHTML =
          '<span class="aicw-handoff-icon">' +
          checkCircleIcon() +
          "</span>" +
          "<span>A team member has joined — they're replying here now.</span>";
      }
    }

    function pollForAgentReplies() {
      if (!messagesEndpoint || !contact || !historyLoaded) return;
      fetch(
        messagesEndpoint +
          "?conversationId=" +
          encodeURIComponent(conversationId) +
          "&since=" +
          encodeURIComponent(lastAgentMessageAt),
      )
        .then(function (res) {
          return res.ok ? res.json() : null;
        })
        .then(function (data) {
          if (!data) return;
          var incoming = data.messages || [];
          incoming.forEach(function (m) {
            appendMessage("agent", m.content);
            history.push({ role: "assistant", content: m.content });
            lastAgentMessageAt = m.createdAt;
          });

          if (data.aiPaused) {
            if (handoffStatus !== "joined") {
              appendSystemNotice("A team member has joined the conversation");
            }
            renderHandoffStatus("joined");
          } else if (data.needsHuman) {
            renderHandoffStatus("waiting");
          } else if (handoffStatus !== "none") {
            // The merchant resumed the AI (or the request was never a real
            // handoff) — drop the banner rather than leave it stale.
            renderHandoffStatus("none");
          }
        })
        .catch(function () {});
    }

    function startAgentPolling() {
      if (agentPollTimer) return;
      historyReady.then(pollForAgentReplies);
      agentPollTimer = window.setInterval(
        pollForAgentReplies,
        AGENT_POLL_INTERVAL_MS,
      );
    }

    function stopAgentPolling() {
      if (!agentPollTimer) return;
      window.clearInterval(agentPollTimer);
      agentPollTimer = null;
    }

    // Tells the backend the shopper left the chat (panel closed, tab hidden
    // or page unloading), so the merchant sees "Left just now" instead of
    // waiting for the poll heartbeat to go stale — see presence.server.ts.
    // Only while the chat is actually open: the heartbeat (the poll) only
    // runs then too. sendBeacon survives page unload; the text/plain Blob
    // keeps it a CORS "simple" request on a headless storefront. The next
    // poll clears it again when the shopper comes back.
    function sendLeftBeacon() {
      if (!messagesEndpoint || !contact || !agentPollTimer) return;
      var payload = JSON.stringify({
        conversationId: conversationId,
        event: "left",
      });
      try {
        var blob = new Blob([payload], { type: "text/plain;charset=UTF-8" });
        if (navigator.sendBeacon && navigator.sendBeacon(messagesEndpoint, blob)) {
          return;
        }
      } catch (err) {
        // Fall through to fetch.
      }
      try {
        fetch(messagesEndpoint, {
          method: "POST",
          body: payload,
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          keepalive: true,
        }).catch(function () {});
      } catch (err) {
        // Best effort only.
      }
    }

    window.addEventListener("pagehide", sendLeftBeacon);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") {
        sendLeftBeacon();
      } else if (agentPollTimer) {
        pollForAgentReplies();
      }
    });

    function showAttachmentError(message) {
      attachmentErrorEl.textContent = message;
      attachmentErrorEl.hidden = false;
      attachmentThumbEl.hidden = true;
      attachmentPreviewEl.hidden = false;
    }

    function clearPendingAttachment() {
      pendingAttachmentUrl = null;
      attachmentPreviewEl.hidden = true;
      attachmentThumbEl.hidden = false;
      attachmentThumbEl.src = "";
      attachmentErrorEl.hidden = true;
      attachmentErrorEl.textContent = "";
    }

    function setPendingAttachment(url) {
      pendingAttachmentUrl = url;
      attachmentErrorEl.hidden = true;
      attachmentThumbEl.hidden = false;
      attachmentThumbEl.src = url;
      attachmentPreviewEl.hidden = false;
    }

    function uploadAttachment(file) {
      attachBtn.disabled = true;
      var formData = new FormData();
      formData.append("file", file);

      fetch(uploadEndpoint, { method: "POST", body: formData })
        .then(function (res) {
          return res
            .json()
            .catch(function () {
              return {};
            })
            .then(function (data) {
              return { ok: res.ok, data: data };
            });
        })
        .then(function (result) {
          if (!result.ok || !result.data || !result.data.url) {
            showAttachmentError(
              (result.data && result.data.error) ||
                "Couldn't upload that image.",
            );
            return;
          }
          setPendingAttachment(result.data.url);
        })
        .catch(function () {
          showAttachmentError("Couldn't upload that image.");
        })
        .finally(function () {
          attachBtn.disabled = false;
        });
    }

    attachBtn.addEventListener("click", function () {
      attachInput.click();
    });

    attachInput.addEventListener("change", function () {
      var file = attachInput.files && attachInput.files[0];
      attachInput.value = "";
      if (!file) return;
      if (file.type.indexOf("image/") !== 0) {
        showAttachmentError("Only images can be attached.");
        return;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        showAttachmentError("Image must be smaller than 5MB.");
        return;
      }
      uploadAttachment(file);
    });

    attachmentRemoveBtn.addEventListener("click", function () {
      clearPendingAttachment();
    });

    resetBtn.addEventListener("click", function () {
      history = [];
      messagesEl.innerHTML = "";
      updateEmptyState();
      if (topicsEl) topicsEl.hidden = false;
      clearPendingAttachment();
      renderHandoffStatus("none");
      lastAgentMessageAt = new Date(0).toISOString();
      removePersisted("aicw-conversation-id");
      conversationId = getConversationId();
    });

    var isFollowing = true;
    var ignoreNextScroll = false;
    var BOTTOM_THRESHOLD = 24;

    function isNearBottom() {
      return (
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <
        BOTTOM_THRESHOLD
      );
    }

    function setFollowing(value) {
      isFollowing = value;
      scrollBottomBtn.hidden = isFollowing;
      scrollBottomBtn.toggleAttribute("inert", isFollowing);
    }

    function scrollToBottom(smooth) {
      ignoreNextScroll = true;
      viewport.scrollTo({
        top: viewport.scrollHeight,
        behavior: smooth ? "smooth" : "auto",
      });
      setFollowing(true);
    }

    viewport.addEventListener("scroll", function () {
      if (ignoreNextScroll) {
        ignoreNextScroll = false;
        return;
      }
      setFollowing(isNearBottom());
    });

    scrollBottomBtn.addEventListener("click", function () {
      scrollToBottom(true);
    });

    bubble.addEventListener("click", function () {
      dismissProactivePeek();
      root.classList.toggle("aicw-open");
      var isOpen = root.classList.contains("aicw-open");
      storeOpenState(isOpen);
      if (!isOpen) {
        sendLeftBeacon();
        stopAgentPolling();
        return;
      }
      if (contact) {
        input.focus();
        startAgentPolling();
      } else {
        gateName.focus();
      }
    });

    closeBtn.addEventListener("click", function () {
      root.classList.remove("aicw-open");
      storeOpenState(false);
      sendLeftBeacon();
      stopAgentPolling();
    });

    // ---- Page scroll lock while the mobile sheet is open ---------------
    //
    // The sheet covers the page, so scrolling it must not scroll the page
    // behind. iOS Safari ignores `overflow: hidden` on body for touch scroll,
    // so the body is pinned with position: fixed and the scroll position is
    // restored on release. Driven by a class observer rather than the three
    // open/close paths (bubble, close button, restore-after-navigation) so a
    // new way of opening can't forget to lock. Desktop keeps the floating
    // card and the page stays scrollable.
    var mobileQuery = window.matchMedia("(max-width: 640px)");
    var scrollLock = null;

    function syncScrollLock() {
      var shouldLock =
        mobileQuery.matches && root.classList.contains("aicw-open");
      var body = document.body;
      if (shouldLock && !scrollLock) {
        scrollLock = {
          y: window.pageYOffset,
          position: body.style.position,
          top: body.style.top,
          width: body.style.width,
          overflow: body.style.overflow,
        };
        body.style.position = "fixed";
        body.style.top = "-" + scrollLock.y + "px";
        body.style.width = "100%";
        body.style.overflow = "hidden";
      } else if (!shouldLock && scrollLock) {
        var saved = scrollLock;
        scrollLock = null;
        body.style.position = saved.position;
        body.style.top = saved.top;
        body.style.width = saved.width;
        body.style.overflow = saved.overflow;
        window.scrollTo(0, saved.y);
      }
    }

    // Keep the sheet inside the *visual* viewport. Opening the iOS keyboard
    // shrinks and pans the visual viewport while the layout viewport stays put,
    // so a sheet anchored to the layout viewport ends up partly off-screen.
    var vv = window.visualViewport;

    function syncViewport() {
      if (
        !vv ||
        !mobileQuery.matches ||
        !root.classList.contains("aicw-open")
      ) {
        root.style.removeProperty("--aicw-vv-h");
        root.style.removeProperty("--aicw-vv-bottom");
        return;
      }
      root.style.setProperty("--aicw-vv-h", Math.round(vv.height) + "px");
      root.style.setProperty(
        "--aicw-vv-bottom",
        Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) +
          "px",
      );
    }

    if (vv) {
      vv.addEventListener("resize", syncViewport);
      vv.addEventListener("scroll", syncViewport);
    }

    var classObserver = new MutationObserver(function () {
      syncScrollLock();
      syncViewport();
    });
    function watchRootClass() {
      classObserver.observe(root, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }
    watchRootClass();

    // A React storefront whose hydration fails re-renders the whole document,
    // leaving a new, empty div in place of ours — the open chat vanished a
    // moment after a page load. Move the live nodes (listeners, messages and
    // open state intact) into whatever element now carries our id.
    function keepMounted() {
      var next = document.getElementById("ai-chat-widget-root");
      if (!next || bubble.parentNode === next) return;
      var previous = root;
      root = next;
      previous.classList.forEach(function (name) {
        root.classList.add(name);
      });
      root.style.cssText = previous.style.cssText;
      root.appendChild(bubble);
      root.appendChild(panelEl);
      if (activePeekEl) root.appendChild(activePeekEl);
      // The body was replaced too, so any scroll lock went with it.
      scrollLock = null;
      watchRootClass();
      syncScrollLock();
      syncViewport();
      if (isFollowing) scrollToBottom(false);
    }
    new MutationObserver(keepMounted).observe(document, {
      childList: true,
      subtree: true,
    });
    keepMounted();
    if (mobileQuery.addEventListener) {
      mobileQuery.addEventListener("change", syncScrollLock);
    }
    syncScrollLock();
    syncViewport();

    gateForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var name = gateName.value.trim();
      var email = gateEmail.value.trim();
      var phone = gatePhone.value.trim();
      var emailValid = !!email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

      if (!name) {
        gateError.textContent = "Please enter your name.";
        gateError.hidden = false;
        gateName.focus();
        return;
      }

      if (!emailValid) {
        gateError.textContent = "Please enter a valid email address.";
        gateError.hidden = false;
        gateEmail.focus();
        return;
      }

      gateError.hidden = true;
      contact = {
        name: name,
        email: email,
        phone: phone,
      };
      storeContact(contact);
      panelEl.classList.remove("aicw-show-gate");
      input.focus();
      // Resume link on a device without stored contact: adopt the linked
      // conversation only if the email just entered matches it, then load
      // its thread. Polling waits for that (see historyReady).
      if (resumeToken) {
        historyLoaded = false;
        historyReady = claimResumedConversation(email).then(function (claimed) {
          return claimed ? restoreHistory() : (historyLoaded = true);
        });
      }
      startAgentPolling();
    });

    // Matches a "Video: <url>" / "Image: <url>" line whole (as the knowledge
    // base prompt instructs the model to emit) so the label doesn't leak
    // into the rendered text — the model doesn't always drop the label even
    // though it's only supposed to echo the bare URL.
    var LABELED_MEDIA_LINE_REGEX =
      /^[ \t]*(?:Video|Image)[ \t]*:[ \t]*(https?:\/\/\S+)[ \t]*$/im;
    // The trailing `[?#]` alternative keeps a `#t=10,15` media fragment (a
    // knowledge entry's video timestamp) attached to the URL instead of
    // truncating the match at the extension.
    var VIDEO_EXT_REGEX = /\.(?:mp4|mov|webm|m3u8)(?:[?#]|$)/i;
    var IMAGE_EXT_REGEX = /\.(?:jpe?g|png|gif|webp|svg)(?:[?#]|$)/i;
    var VIDEO_URL_REGEX = /https?:\/\/\S+\.(?:mp4|mov|webm|m3u8)(?:[?#]\S*)?/i;
    var IMAGE_URL_REGEX =
      /https?:\/\/\S+\.(?:jpe?g|png|gif|webp|svg)(?:[?#]\S*)?/i;

    function extractMedia(text) {
      var labeled = text.match(LABELED_MEDIA_LINE_REGEX);
      if (labeled) {
        var url = labeled[1];
        var isVideo = VIDEO_EXT_REGEX.test(url);
        var isImage = !isVideo && IMAGE_EXT_REGEX.test(url);
        if (isVideo || isImage) {
          return {
            url: url,
            isVideo: isVideo,
            matchText: labeled[0],
            index: labeled.index,
          };
        }
      }
      var video = text.match(VIDEO_URL_REGEX);
      if (video) {
        return {
          url: video[0],
          isVideo: true,
          matchText: video[0],
          index: video.index,
        };
      }
      var image = text.match(IMAGE_URL_REGEX);
      if (image) {
        return {
          url: image[0],
          isVideo: false,
          matchText: image[0],
          index: image.index,
        };
      }
      return null;
    }

    // Only ever used to build an <a> via createElement/textContent — never
    // innerHTML — and only once the href passed the http(s) check below, so
    // AI-generated or merchant-entered text can't inject markup or a
    // javascript:/data: URL.
    function isHttpUrl(value) {
      try {
        var protocol = new URL(value, window.location.href).protocol;
        return protocol === "http:" || protocol === "https:";
      } catch (err) {
        return false;
      }
    }

    function appendSafeLink(el, href, label) {
      var a = document.createElement("a");
      a.href = toStorefrontUrl(href);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = label;
      el.appendChild(a);
    }

    // Trailing sentence punctuation (".", ",", "!", "?", ";", ":") is almost
    // never part of the URL itself — strip it off an autolinked bare URL so
    // "visit https://example.com." doesn't link-wrap the period.
    var TRAILING_PUNCTUATION_REGEX = /[.,!?;:]+$/;
    var MARKDOWN_LINK_PART_REGEX = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;

    // Minimal **bold** support plus [text](url) markdown links and bare
    // http(s) URL autolinking, applied within a single line/paragraph.
    function appendInlineFormatted(el, text) {
      var parts = text.split(
        /(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*]+\*\*|https?:\/\/[^\s<>"')\]]+)/g,
      );
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part) continue;

        var linkMatch = part.match(MARKDOWN_LINK_PART_REGEX);
        if (linkMatch) {
          if (isHttpUrl(linkMatch[2])) {
            appendSafeLink(el, linkMatch[2], linkMatch[1]);
          } else {
            el.appendChild(document.createTextNode(part));
          }
          continue;
        }

        if (
          part.slice(0, 2) === "**" &&
          part.slice(-2) === "**" &&
          part.length > 4
        ) {
          var strong = document.createElement("strong");
          strong.textContent = part.slice(2, -2);
          el.appendChild(strong);
          continue;
        }

        if (/^https?:\/\//.test(part)) {
          var trailingMatch = part.match(TRAILING_PUNCTUATION_REGEX);
          var trailing = trailingMatch ? trailingMatch[0] : "";
          var url = trailing
            ? part.slice(0, part.length - trailing.length)
            : part;
          if (isHttpUrl(url)) {
            // Show the address the link really opens (see toStorefrontUrl).
            appendSafeLink(el, url, toStorefrontUrl(url));
            if (trailing) el.appendChild(document.createTextNode(trailing));
          } else {
            el.appendChild(document.createTextNode(part));
          }
          continue;
        }

        el.appendChild(document.createTextNode(part));
      }
    }

    // Minimal markdown: paragraphs plus "* "/"- " bullet lists, each line
    // supporting **bold**. Deliberately built with createElement/textContent
    // rather than innerHTML so AI-generated or merchant-entered text can
    // never inject markup.
    function appendFormattedBlock(container, text) {
      var lines = text.split("\n");
      var i = 0;
      while (i < lines.length) {
        var line = lines[i];
        if (/^\s*[-*]\s+/.test(line)) {
          var ul = document.createElement("ul");
          ul.className = "aicw-message-list";
          while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
            var li = document.createElement("li");
            appendInlineFormatted(li, lines[i].replace(/^\s*[-*]\s+/, ""));
            ul.appendChild(li);
            i++;
          }
          container.appendChild(ul);
        } else if (line.trim() === "") {
          i++;
        } else {
          var p = document.createElement("p");
          p.className = "aicw-message-paragraph";
          appendInlineFormatted(p, line);
          container.appendChild(p);
          i++;
        }
      }
    }

    // Matches the sentinel(s) appended by product-card-stream.server.ts
    // after the stream's natural text ends — see
    // textStreamWithProductCardsAndNavigation. Only valid to call once the
    // stream is fully drained (see the "chunk.done" branch in the submit
    // handler below) — a partial chunk mid-stream can't be reliably
    // JSON.parse'd. Not anchored to the end of the string, since the two
    // sentinels can both be present and only one of them is actually last.
    //
    // Each sentinel's own text always starts with exactly "\n\n" when the
    // server appends it (see product-card-stream.server.ts), but the
    // model's own reply can itself end with trailing whitespace/newlines —
    // seen live as a raw unstripped "<!--AICW_HANDOFF-->" left in a
    // shopper-facing bubble when the model's text happened to end with an
    // extra newline, pushing the separator past the exact two this used to
    // require. \s* tolerates however much whitespace actually ends up
    // there instead of demanding precisely "\n\n".
    var PRODUCTS_SENTINEL_REGEX = /\s*<!--AICW_PRODUCTS:(\[.*?\])-->/;
    var NAVIGATE_SENTINEL_REGEX = /\s*<!--AICW_NAVIGATE:(\{.*?\})-->/;
    // Appended only to a deterministic workflow-question reply (see
    // workflowQuestionResponseText in apps.chat-widget.chat.tsx) — the
    // question's preset answers, rendered as buttons below the bubble.
    var WORKFLOW_OPTIONS_SENTINEL_REGEX =
      /\s*<!--AICW_WORKFLOW_OPTIONS:(\[.*?\])-->/;
    // Flag-only (no JSON payload) — appended when the assistant called
    // requestHumanHandoff this turn. See renderHandoffStatus's "waiting"
    // branch, which this drives for an instant loader instead of waiting on
    // the next messages.tsx poll.
    var HANDOFF_SENTINEL_REGEX = /\s*<!--AICW_HANDOFF-->/;

    function extractProductCards(text) {
      var products = [];
      var navigateTarget = null;
      var workflowOptions = [];
      var handoffRequested = false;

      var handoffMatch = text.match(HANDOFF_SENTINEL_REGEX);
      if (handoffMatch) {
        handoffRequested = true;
        text =
          text.slice(0, handoffMatch.index) +
          text.slice(handoffMatch.index + handoffMatch[0].length);
      }

      var productsMatch = text.match(PRODUCTS_SENTINEL_REGEX);
      if (productsMatch) {
        try {
          products = JSON.parse(productsMatch[1]);
        } catch (err) {
          products = [];
        }
        text =
          text.slice(0, productsMatch.index) +
          text.slice(productsMatch.index + productsMatch[0].length);
      }

      var navigateMatch = text.match(NAVIGATE_SENTINEL_REGEX);
      if (navigateMatch) {
        try {
          navigateTarget = JSON.parse(navigateMatch[1]);
        } catch (err) {
          navigateTarget = null;
        }
        text =
          text.slice(0, navigateMatch.index) +
          text.slice(navigateMatch.index + navigateMatch[0].length);
      }

      var workflowOptionsMatch = text.match(WORKFLOW_OPTIONS_SENTINEL_REGEX);
      if (workflowOptionsMatch) {
        try {
          workflowOptions = JSON.parse(workflowOptionsMatch[1]);
        } catch (err) {
          workflowOptions = [];
        }
        text =
          text.slice(0, workflowOptionsMatch.index) +
          text.slice(
            workflowOptionsMatch.index + workflowOptionsMatch[0].length,
          );
      }

      return {
        text: text,
        products: products,
        navigateTarget: navigateTarget,
        workflowOptions: workflowOptions,
        handoffRequested: handoffRequested,
      };
    }

    // Shopify hands out product urls on the shop's primary domain
    // (Product.onlineStoreUrl), and that isn't always the storefront the
    // shopper is on: a headless store's primary domain is often its checkout
    // host (e.g. checkout.example.com while Hydrogen serves example.com), and
    // an unpublished-theme shop falls back to *.myshopify.com. Following such
    // a link sends the shopper off the storefront, and navigateToProduct's
    // same-origin guard refused it outright, so "taking you to the product"
    // did nothing. A product page lives at the same path on the storefront,
    // so re-home a /products/ url from the shop's own hosts onto the current
    // origin. Only hosts that are plainly the same shop are rewritten
    // (*.myshopify.com, or a sibling subdomain of the current host), so an
    // unrelated site's link is left alone.
    var PRODUCT_PATH_REGEX = /(^|\/)products\/[^/]+/;

    function isSameShopHost(host) {
      var current = window.location.hostname.toLowerCase();
      host = host.toLowerCase();
      if (/\.myshopify\.com$/.test(host)) return true;
      var currentBase = current.replace(/^www\./, "");
      if (host.replace(/^www\./, "") === currentBase) return true;
      // Sibling subdomain: checkout.example.com next to example.com or
      // shop.example.com. A bare public suffix ("com") never counts.
      var parent = host.split(".").slice(1).join(".");
      if (parent.indexOf(".") === -1) return false;
      return (
        currentBase === parent ||
        currentBase.slice(-(parent.length + 1)) === "." + parent
      );
    }

    function toStorefrontUrl(url) {
      try {
        var resolved = new URL(url, window.location.href);
        if (resolved.origin === window.location.origin) return resolved.href;
        if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
          return url;
        }
        if (!PRODUCT_PATH_REGEX.test(resolved.pathname)) return url;
        if (!isSameShopHost(resolved.hostname)) return url;
        return (
          window.location.origin +
          resolved.pathname +
          resolved.search +
          resolved.hash
        );
      } catch (err) {
        return url;
      }
    }

    // Same-origin product urls only — never hand a shopper's browser off to
    // an arbitrary host from model output. Relative urls (e.g.
    // "/products/x") resolve against the current page and are always
    // same-origin.
    function isSameOriginUrl(url) {
      try {
        return (
          new URL(url, window.location.href).origin === window.location.origin
        );
      } catch (err) {
        return false;
      }
    }

    // Navigates the shopper to a product page the assistant picked out.
    // Runs after a short delay so they have a moment to read the assistant's
    // confirmation line first. The open flag + conversationId + contact are
    // already persisted (open flag in sessionStorage, conversationId + contact
    // in localStorage), so the reloaded page's widget reopens
    // with this same conversation (see getStoredOpenState()/restoreHistory
    // above).
    var NAVIGATE_DELAY_MS = 900;

    function navigateToProduct(navigateTarget) {
      if (!navigateTarget || !navigateTarget.url) return;
      var targetUrl = toStorefrontUrl(navigateTarget.url);
      if (!isSameOriginUrl(targetUrl)) return;

      var destination = new URL(targetUrl, window.location.href);
      if (
        destination.pathname === window.location.pathname &&
        destination.search === window.location.search
      ) {
        return;
      }

      storeOpenState(true);
      window.setTimeout(function () {
        window.location.href = destination.href;
      }, NAVIGATE_DELAY_MS);
    }

    function formatPrice(price) {
      if (!price || !price.amount) return null;
      var amount = Number(price.amount);
      if (isNaN(amount)) return null;
      try {
        return new Intl.NumberFormat(undefined, {
          style: "currency",
          currency: price.currencyCode || "USD",
        }).format(amount);
      } catch (err) {
        return price.amount + " " + (price.currencyCode || "");
      }
    }

    function renderProductCards(container, products) {
      var row = document.createElement("div");
      row.className = "aicw-product-row";
      products.forEach(function (product) {
        var card = document.createElement("a");
        card.className = "aicw-product-card";
        card.href = product.url ? toStorefrontUrl(product.url) : "#";
        card.target = "_blank";
        card.rel = "noreferrer";

        if (product.image) {
          var img = document.createElement("img");
          img.className = "aicw-product-image";
          img.src = product.image;
          img.alt = product.title || "";
          card.appendChild(img);
        } else {
          var placeholder = document.createElement("div");
          placeholder.className = "aicw-product-image-placeholder";
          card.appendChild(placeholder);
        }

        var info = document.createElement("div");
        info.className = "aicw-product-info";

        var title = document.createElement("span");
        title.className = "aicw-product-title";
        title.textContent = product.title || "";
        info.appendChild(title);

        var meta = document.createElement("span");
        meta.className = "aicw-product-meta";

        var priceLabel = formatPrice(product.price);
        if (priceLabel) {
          var price = document.createElement("span");
          price.className = "aicw-product-price";
          price.textContent = priceLabel;
          meta.appendChild(price);
        }

        // Matches the Figma card: in-stock products show just title + price,
        // with no positive "In stock" label — the meta line only appears at
        // all when a product needs the out-of-stock callout.
        if (!product.inStock) {
          var stock = document.createElement("span");
          stock.className = "aicw-product-out-of-stock";
          stock.textContent = "Out of stock";
          meta.appendChild(stock);
        }

        info.appendChild(meta);
        card.appendChild(info);
        row.appendChild(card);
      });
      container.appendChild(row);
    }

    // Builds a <video> for a URL that may carry a `#t=start,end` media
    // fragment (a knowledge entry's video timestamp). Most browsers honour
    // the fragment on their own, but not all of them do for streamed CDN
    // media, so the start seek and the stop-at-end are enforced here too.
    function createTimestampedVideo(url) {
      var video = document.createElement("video");
      video.className = "aicw-message-video";
      video.src = url;
      video.controls = true;
      video.setAttribute("playsinline", "");

      var fragment = url.match(/#t=(\d+(?:\.\d+)?)?(?:,(\d+(?:\.\d+)?))?/);
      if (!fragment) return video;

      var start = fragment[1] === undefined ? null : parseFloat(fragment[1]);
      var end = fragment[2] === undefined ? null : parseFloat(fragment[2]);

      if (start !== null && !isNaN(start)) {
        video.addEventListener("loadedmetadata", function () {
          if (video.currentTime < start) video.currentTime = start;
        });
      }

      if (end !== null && !isNaN(end)) {
        // Re-arms whenever the shopper scrubs back before the end, so
        // replaying the clip works instead of pausing instantly forever.
        var stopped = false;
        video.addEventListener("timeupdate", function () {
          if (video.currentTime < end - 0.25) {
            stopped = false;
            return;
          }
          if (stopped) return;
          stopped = true;
          video.pause();
        });
      }

      return video;
    }

    function renderMessageContent(el, text) {
      el.innerHTML = "";
      var media = extractMedia(text);
      if (!media) {
        appendFormattedBlock(el, text);
        return;
      }

      var remainder = (
        text.slice(0, media.index) +
        text.slice(media.index + media.matchText.length)
      ).trim();

      if (remainder) {
        var textEl = document.createElement("div");
        textEl.className = "aicw-message-text";
        appendFormattedBlock(textEl, remainder);
        el.appendChild(textEl);
      }

      if (media.isVideo) {
        el.appendChild(createTimestampedVideo(media.url));
      } else {
        var image = document.createElement("img");
        image.className = "aicw-message-image";
        image.src = media.url;
        image.alt = "";
        el.appendChild(image);
      }
    }

    function fetchFeaturedProducts() {
      if (
        !settings.showFeaturedProducts ||
        !settings.featuredProductsCollectionHandle
      ) {
        return;
      }
      fetch(
        "/collections/" +
          encodeURIComponent(settings.featuredProductsCollectionHandle) +
          "/products.json?limit=6",
      )
        .then(function (res) {
          return res.ok ? res.json() : null;
        })
        .then(function (data) {
          var products = (data && data.products) || [];
          if (products.length === 0) return;
          var mapped = products.map(function (p) {
            var variant = (p.variants && p.variants[0]) || {};
            return {
              title: p.title,
              url: "/products/" + p.handle,
              image: p.images && p.images[0] ? p.images[0].src : null,
              price: variant.price
                ? { amount: variant.price, currencyCode: "" }
                : null,
              inStock: variant.available !== false,
            };
          });
          if (!featuredProductsEl) return;
          featuredProductsHasProducts = true;
          // The shopper may have already started chatting by the time this
          // resolves (it's an async storefront fetch) — don't pop the strip
          // back open over an in-progress conversation.
          featuredProductsEl.hidden = history.length > 0;
          renderProductCards(featuredProductsEl, mapped);
        })
        .catch(function () {});
    }

    var STEP_ICON =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">' +
      '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>';
    var SPARKLE_ICON =
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
      '<path d="M13 3l2.2 6.8L22 12l-6.8 2.2L13 21l-2.2-6.8L4 12l6.8-2.2z"/></svg>';

    function createSpan(className, text) {
      var span = document.createElement("span");
      span.className = className;
      span.textContent = text;
      return span;
    }

    // What the shopper sees until the reply's first words: the steps the
    // server reports (see createStatusChannel) and a running timer. The reply
    // replaces it, which also stops the timer.
    function renderTypingIndicator(el) {
      el.innerHTML = "";
      var wrap = document.createElement("div");
      wrap.className = "aicw-thinking";
      wrap.setAttribute("role", "status");

      var steps = document.createElement("ul");
      steps.className = "aicw-steps";
      wrap.appendChild(steps);

      var working = document.createElement("div");
      working.className = "aicw-working";
      working.innerHTML = SPARKLE_ICON;
      working.appendChild(createSpan("aicw-working-label", "Working"));
      var time = createSpan("aicw-working-time", "0.0s");
      time.setAttribute("aria-hidden", "true");
      working.appendChild(time);
      wrap.appendChild(working);
      el.appendChild(wrap);

      var startedAt = Date.now();
      var timer = window.setInterval(function () {
        if (!wrap.isConnected) {
          window.clearInterval(timer);
          return;
        }
        time.textContent = ((Date.now() - startedAt) / 1000).toFixed(1) + "s";
      }, 100);
    }

    // A step sent again under the same id (the search, once it has results)
    // updates the row it already has.
    function renderStatusStep(el, step) {
      var list = el.querySelector(".aicw-steps");
      if (!list || !step || !step.id) return;
      var row = list.querySelector('[data-step="' + step.id + '"]');
      if (!row) {
        row = document.createElement("li");
        row.className = "aicw-step";
        row.setAttribute("data-step", step.id);
        list.appendChild(row);
      }
      row.innerHTML = STEP_ICON;
      row.appendChild(createSpan("aicw-step-label", step.label || ""));
      if (step.detail) {
        row.appendChild(createSpan("aicw-step-detail", step.detail));
      }
      if (step.images && step.images.length > 0) {
        var images = document.createElement("span");
        images.className = "aicw-step-images";
        step.images.forEach(function (src) {
          var img = document.createElement("img");
          img.src = src;
          img.alt = "";
          images.appendChild(img);
        });
        row.appendChild(images);
      }
    }

    var STATUS_SENTINEL_REGEX = /<!--AICW_STATUS:(\{.*?\})-->/g;

    // Splits a part-received stream into the status steps and the reply text
    // that is safe to show: every trailing comment, finished or not, is held
    // back so none of it flashes up as text.
    function readStream(full) {
      var steps = [];
      var text = full.replace(STATUS_SENTINEL_REGEX, function (match, json) {
        try {
          steps.push(JSON.parse(json));
        } catch (err) {
          // A step that doesn't parse is simply not shown.
        }
        return "";
      });
      return {
        steps: steps,
        text: text,
        visible: text.replace(/<!--[\s\S]*$|<(!-?)?$/, ""),
      };
    }

    function appendMessage(role, text) {
      var el = document.createElement("div");
      el.className = "aicw-message aicw-message-" + role;
      renderMessageContent(el, text);
      if (role === "agent") {
        var labelEl = document.createElement("span");
        labelEl.className = "aicw-message-agent-label";
        labelEl.textContent = settings.agentLabel || "Support agent";
        el.insertBefore(labelEl, el.firstChild);
      }
      messagesEl.appendChild(el);
      updateEmptyState();
      if (isFollowing) scrollToBottom(false);
      return el;
    }

    function autoResizeInput() {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 100) + "px";
    }

    input.addEventListener("input", autoResizeInput);

    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        form.requestSubmit();
      }
    });

    // Shared by the composer submit handler and startWorkflow below — both
    // POST to chatEndpoint and stream the reply into an assistant bubble the
    // same way; a workflow question reply just never carries product-card or
    // navigate sentinels, so extractProductCards is a no-op for it.
    async function sendChatRequest(payload, assistantEl) {
      try {
        // Lets the server write product links for the storefront the shopper
        // is on rather than the shop's checkout domain.
        payload.storefrontOrigin = window.location.origin;
        payload.status = true;
        var response = await fetch(chatEndpoint, {
          method: "POST",
          headers: { "Content-Type": chatContentType },
          body: JSON.stringify(payload),
        });

        if (!response.ok || !response.body) {
          // 402 is the store's monthly conversation limit — the body carries a
          // shopper-facing sentence worth showing instead of the generic error.
          var fallback = "Sorry, something went wrong. Please try again.";
          // 503 means the AI backend itself is unavailable (no key configured,
          // or one that Google is refusing). "Please try again" would be a lie
          // — retrying can't fix it — so point the shopper at a human instead.
          // Mirrors AI_UNAVAILABLE_MESSAGE in app/ai-status.server.ts, which
          // covers the same failure once it happens mid-stream.
          var unavailable =
            "Sorry — the assistant is temporarily unavailable right now. " +
            "Please contact the store directly and someone will help you.";
          if (response.status === 402) {
            try {
              var limitText = await response.text();
              assistantEl.textContent = limitText || fallback;
            } catch (readErr) {
              assistantEl.textContent = fallback;
            }
          } else if (response.status === 503) {
            assistantEl.textContent = unavailable;
          } else {
            assistantEl.textContent = fallback;
          }
          return;
        }

        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var full = "";

        for (;;) {
          var chunk = await reader.read();
          if (chunk.done) break;
          full += decoder.decode(chunk.value, { stream: true });
          var received = readStream(full);
          // The thinking steps stay up until there are words to replace them.
          if (received.visible.trim()) {
            renderMessageContent(assistantEl, received.visible);
          } else {
            received.steps.forEach(function (step) {
              renderStatusStep(assistantEl, step);
            });
          }
          if (isFollowing) scrollToBottom(false);
        }

        var extracted = extractProductCards(readStream(full).text);

        if (extracted.handoffRequested) {
          renderHandoffStatus("waiting");
        }

        // An empty reply means the AI has been paused for this conversation
        // (a human agent has taken over — see apps.chat-widget.chat.tsx) and
        // intentionally has nothing to say. Drop the placeholder bubble
        // instead of leaving an empty one sitting in the thread; the
        // shopper's message was still saved, and the agent's own reply will
        // show up via the apps.chat-widget.messages.tsx poll below.
        if (
          !extracted.text.trim() &&
          extracted.products.length === 0 &&
          extracted.workflowOptions.length === 0 &&
          !extracted.navigateTarget
        ) {
          assistantEl.remove();
          return;
        }

        renderMessageContent(assistantEl, extracted.text);
        if (extracted.products.length > 0) {
          appendProductCards(extracted.products);
          saveCards(extracted.text, extracted.products);
        }
        if (extracted.workflowOptions.length > 0) {
          renderWorkflowOptions(extracted.workflowOptions);
        }
        if (isFollowing) scrollToBottom(false);

        history.push({ role: "assistant", content: extracted.text });
        navigateToProduct(extracted.navigateTarget);
      } catch (err) {
        assistantEl.textContent =
          "Sorry, something went wrong. Please try again.";
      }
    }

    // A workflow question's preset answers (see WORKFLOW_OPTIONS_SENTINEL_REGEX
    // above), rendered as a row of buttons under the assistant's bubble, plus
    // an "Other" button so the shopper can still type something not listed.
    // Picking any of them just submits it exactly like typed free text — the
    // server can't tell the difference and doesn't need to.
    function renderWorkflowOptions(options) {
      var wrap = document.createElement("div");
      wrap.className = "aicw-workflow-options";

      function pick(value) {
        wrap.remove();
        submitUserMessage(value);
      }

      options.forEach(function (option) {
        var button = document.createElement("button");
        button.type = "button";
        button.className = "aicw-workflow-option";
        button.textContent = option;
        button.addEventListener("click", function () {
          pick(option);
        });
        wrap.appendChild(button);
      });

      var otherButton = document.createElement("button");
      otherButton.type = "button";
      otherButton.className = "aicw-workflow-option aicw-workflow-option-other";
      otherButton.textContent = "Other";
      otherButton.addEventListener("click", function () {
        wrap.remove();
        input.focus();
      });
      wrap.appendChild(otherButton);

      messagesEl.appendChild(wrap);
      if (isFollowing) scrollToBottom(false);
    }

    // Shared by the composer submit handler and the workflow-options buttons
    // above — both ultimately send a shopper message the same way, whether
    // typed or picked from a preset answer.
    async function submitUserMessage(outgoingContent) {
      if (!outgoingContent) return;

      sendBtn.disabled = true;
      scrollToBottom(false);
      appendMessage("user", outgoingContent);
      history.push({ role: "user", content: outgoingContent });

      var assistantEl = appendMessage("assistant", "");
      renderTypingIndicator(assistantEl);

      try {
        await sendChatRequest(
          {
            messages: history,
            conversationId: conversationId,
            contact: contact,
            proactiveRuleId: activeProactiveRuleId,
          },
          assistantEl,
        );
      } finally {
        sendBtn.disabled = false;
      }
    }

    // Picking a topic button starts a guided workflow: the server serves its
    // first preconfigured question with no AI call (see startWorkflowId in
    // apps.chat-widget.chat.tsx). Every following turn goes through the
    // normal composer submit handler below — the server alone tracks
    // whether an incoming message is a workflow answer or free-form chat.
    function startWorkflow(workflowId) {
      if (topicsEl) topicsEl.hidden = true;
      emptyState.hidden = true;
      messagesEl.hidden = false;

      var assistantEl = appendMessage("assistant", "");
      renderTypingIndicator(assistantEl);

      sendChatRequest(
        {
          messages: [],
          conversationId: conversationId,
          contact: contact,
          startWorkflowId: workflowId,
        },
        assistantEl,
      ).then(function () {
        input.focus();
      });
    }

    if (topicsEl) {
      topicsEl.addEventListener("click", function (event) {
        var button = event.target.closest(".aicw-topic-button");
        if (!button) return;
        startWorkflow(button.getAttribute("data-workflow-id"));
      });
    }

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      var text = input.value.trim();
      var attachmentUrl = pendingAttachmentUrl;
      if (!text && !attachmentUrl) return;

      // The attached image rides along as a bare url line — the same
      // convention extractMedia() already renders inline for knowledge-base
      // media, so the shopper's own bubble shows the image with no extra
      // rendering logic, and the server can pull it back out for Gemini
      // vision (see ATTACHMENT_IMAGE_URL_REGEX in apps.chat-widget.chat.tsx).
      var outgoingContent = attachmentUrl
        ? text
          ? text + "\n\n" + attachmentUrl
          : attachmentUrl
        : text;

      input.value = "";
      autoResizeInput();
      clearPendingAttachment();
      await submitUserMessage(outgoingContent);
    });
  }

  // Every failure path here used to be swallowed, so a widget that never
  // appeared gave no clue why. The common causes are all diagnosable from the
  // response: a password-protected store 302s app proxy requests to /password
  // (so this resolves to HTML with a 200), and a proxy subpath owned by a
  // different app 404s. Log which one it was.
  fetch(settingsEndpoint)
    .then(function (res) {
      if (!res.ok) {
        console.warn(
          "[AI Chat Widget] Settings request failed (" +
            res.status +
            "). The app proxy at " +
            settingsEndpoint +
            " may belong to a different app, or the app is not installed.",
        );
        return null;
      }
      var contentType = res.headers.get("content-type") || "";
      if (contentType.indexOf("application/json") === -1) {
        console.warn(
          "[AI Chat Widget] Settings request returned " +
            (contentType || "an unknown content type") +
            " instead of JSON — the app proxy request was redirected, which " +
            "happens on a password-protected store. Disable the storefront " +
            "password, or preview from an authenticated session.",
        );
        return null;
      }
      return res.json();
    })
    .then(function (settings) {
      if (settings && settings.enabled === false) {
        console.warn(
          "[AI Chat Widget] The widget is turned off in the app settings.",
        );
      }
      init(settings ? mergeSettings(settings, blockSettings) : settings);
    })
    .catch(function (err) {
      console.warn("[AI Chat Widget] Could not load settings.", err);
    });
})();
