import type { LanguageModel } from "ai";

type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: "v4" }>;
type CallOptions = Parameters<LanguageModelV4["doStream"]>[0];
type StreamResult = Awaited<ReturnType<LanguageModelV4["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

// How long the merchant's chosen model gets to start answering (any text,
// reasoning or tool-call output) before this step is handed to the fallback.
// Seen live on 2026-11-30: gemini-3.6-flash under Google's "high demand"
// either answered 503 or held the connection open for minutes with no
// tokens, and with no timeout a shopper's message hung until Vercel killed
// the function at 300 s.
export const FIRST_OUTPUT_TIMEOUT_MS = 10_000;

// After a model times out or returns a 5xx, later steps on this warm
// instance go straight to the fallback for this long instead of each paying
// the full timeout again. Keyed per credential (see `cooldownScope`), so one
// shop's slow or broken own key never moves another shop off its model.
const OVERLOAD_COOLDOWN_MS = 2 * 60 * 1000;
const overloadedUntil = new Map<string, number>();

function isOverload(error: unknown) {
  if (error instanceof FirstOutputTimeout) return true;
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status >= 500;
}

// Parts every stream emits before the model has produced anything, so they
// don't prove the model is actually answering.
const SETUP_PARTS = new Set<string>([
  "stream-start",
  "response-metadata",
  "raw",
]);

class FirstOutputTimeout extends Error {
  constructor() {
    super(`Model produced no output within ${FIRST_OUTPUT_TIMEOUT_MS} ms`);
  }
}

function beforeDeadline<T>(
  promise: PromiseLike<T>,
  deadline: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new FirstOutputTimeout()),
      Math.max(0, deadline - Date.now()),
    );
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Wraps the merchant's Gemini model so a step that errors or stays silent
 * past FIRST_OUTPUT_TIMEOUT_MS is re-run on `fallback` instead. Only the
 * start of a step can fall back — once output has streamed to the shopper,
 * a later failure surfaces as a normal stream error.
 *
 * `cooldownScope` identifies the API key in use: the shop's domain when it
 * brings its own key, a fixed value for the app's shared key.
 */
export function withModelFallback(
  primary: LanguageModelV4,
  fallback: LanguageModelV4,
  cooldownScope: string,
): LanguageModelV4 {
  const cooldownKey = `${cooldownScope}:${primary.modelId}`;

  async function streamPrimary(options: CallOptions): Promise<StreamResult> {
    const deadline = Date.now() + FIRST_OUTPUT_TIMEOUT_MS;
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(options.abortSignal?.reason);
    options.abortSignal?.addEventListener("abort", forwardAbort, {
      once: true,
    });

    try {
      const result = await beforeDeadline(
        primary.doStream({ ...options, abortSignal: controller.signal }),
        deadline,
      );
      const reader = result.stream.getReader();
      const buffered: StreamPart[] = [];
      try {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const { done, value } = await beforeDeadline(reader.read(), deadline);
          if (done) break;
          if (value.type === "error") throw value.error;
          buffered.push(value);
          if (!SETUP_PARTS.has(value.type)) break;
        }
      } catch (error) {
        reader.cancel().catch(() => {});
        throw error;
      }

      return {
        ...result,
        stream: new ReadableStream<StreamPart>({
          start(streamController) {
            for (const part of buffered) streamController.enqueue(part);
          },
          async pull(streamController) {
            const { done, value } = await reader.read();
            if (done) streamController.close();
            else streamController.enqueue(value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        }),
      };
    } catch (error) {
      controller.abort();
      options.abortSignal?.removeEventListener("abort", forwardAbort);
      throw error;
    }
  }

  function logFallback(error: unknown) {
    if (isOverload(error)) {
      overloadedUntil.set(cooldownKey, Date.now() + OVERLOAD_COOLDOWN_MS);
    }
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `[gemini-fallback] ${primary.modelId} -> ${fallback.modelId}: ${reason.slice(0, 200)}`,
    );
  }

  function primaryCoolingDown() {
    return (overloadedUntil.get(cooldownKey) ?? 0) > Date.now();
  }

  return {
    specificationVersion: "v4",
    provider: primary.provider,
    modelId: primary.modelId,
    supportedUrls: primary.supportedUrls,
    async doGenerate(options) {
      if (primaryCoolingDown()) return fallback.doGenerate(options);
      try {
        return await primary.doGenerate(options);
      } catch (error) {
        if (options.abortSignal?.aborted) throw error;
        logFallback(error);
        return fallback.doGenerate(options);
      }
    },
    async doStream(options) {
      if (primaryCoolingDown()) return fallback.doStream(options);
      try {
        return await streamPrimary(options);
      } catch (error) {
        if (options.abortSignal?.aborted) throw error;
        logFallback(error);
        return fallback.doStream(options);
      }
    },
  };
}
