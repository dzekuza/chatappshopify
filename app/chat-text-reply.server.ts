// The widget shows product cards and page navigation from tool calls, so a
// model turn that only calls tools reaches the shopper as a bare card. These
// two settings make sure every reply also has words.

export const MAX_REPLY_STEPS = 4;

/** Keeps the final allowed step for writing: no tool call can use it up. */
export function reserveLastStepForText({ stepNumber }: { stepNumber: number }) {
  return stepNumber >= MAX_REPLY_STEPS - 1
    ? { toolChoice: "none" as const }
    : {};
}

/**
 * Passes the reply through; if it finished without any text, asks once more
 * (`writeReply`, no tools) and streams that instead. A failed model call also
 * just ends the text stream, so `lastResort` covers a second failure.
 */
export function ensureTextReply(
  source: ReadableStream<string>,
  writeReply: () => ReadableStream<string>,
  lastResort: string,
): ReadableStream<string> {
  return new ReadableStream<string>({
    async start(controller) {
      let hasText = false;
      const pipe = async (stream: ReadableStream<string>) => {
        const reader = stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          if (value.trim()) hasText = true;
          controller.enqueue(value);
        }
      };

      try {
        await pipe(source);
        if (!hasText) await pipe(writeReply());
        if (!hasText) controller.enqueue(lastResort);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

/** Extra system text for the second ask: what the tools already did. */
export function writeReplyInstruction(
  products: unknown[] | null,
  navigatingTo: string | null,
) {
  return [
    "You have already used your tools for this reply and written nothing yet. Write the reply to the shopper now, as text, following all the instructions above. Do not mention tools.",
    products?.length
      ? `searchProducts returned these products, which are shown to the shopper as cards under your text:\n${JSON.stringify(products)}`
      : "",
    navigatingTo
      ? `The shopper's browser is about to open this product page: ${navigatingTo}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
