import { isStepCount, streamText, type LanguageModel, type ModelMessage } from "ai";
import type { EmbedFn } from "@/lib/ai/embeddings";
import type { RateLimiter } from "@/lib/rate-limit";
import type { Channel, Conversation, StoredMessage, SupportStore } from "@/lib/store/types";
import { detectHandoff, startHandoff } from "./handoff";
import { buildInstructions, languageReminder } from "./instructions";
import { detectLanguage, type Language } from "./language";
import { findPolicies, type PolicyExcerpt } from "./policies";
import { replies } from "./replies";
import { ticketStatusTransform } from "./ticket-status";
import { createSupportTools } from "./tools";

export const HISTORY_LIMIT = 20;
export const MAX_STEPS = 6;
export const PREFETCHED_POLICIES = 3;
// A support question fits easily. Longer pastes get cut so one message
// can't fill the model's context.
export const MAX_MESSAGE_CHARS = 1000;

type StreamOptions = Parameters<typeof streamText>[0];

export type RespondDeps = {
  store: SupportStore;
  model: LanguageModel;
  embed: EmbedFn;
  limiter: RateLimiter;
  providerOptions?: StreamOptions["providerOptions"];
  now?: () => Date;
};

export type IncomingMessage = {
  channel: Channel;
  externalId: string;
  text: string;
};

export type Reply =
  | { kind: "rate_limited"; text: string; retryAfterSeconds: number }
  | { kind: "handoff"; text: string }
  | { kind: "model"; result: ReturnType<typeof streamModelReply>; language: Language };

/**
 * One customer message in, one reply out. Shared by the web chat and the
 * Telegram webhook so both channels get the same guardrails.
 */
export async function respond(deps: RespondDeps, incoming: IncomingMessage): Promise<Reply> {
  const { store, limiter } = deps;
  const { channel, externalId } = incoming;
  const text = incoming.text.trim().slice(0, MAX_MESSAGE_CHARS);

  const limit = limiter.check(`${channel}:${externalId}`);
  if (!limit.allowed) {
    return {
      kind: "rate_limited",
      text: replies.rateLimited(detectLanguage(text), limit.retryAfterSeconds),
      retryAfterSeconds: limit.retryAfterSeconds,
    };
  }

  const conversation = await store.getOrCreateConversation(channel, externalId);
  const history = await store.getRecentMessages(conversation.id, HISTORY_LIMIT);
  await store.saveMessage(conversation.id, { role: "user", content: text });

  // A message like "KN-10234, bagus@example.com" says nothing about language,
  // so keep the one the customer used before.
  const previous = history.findLast((m) => m.role === "user");
  const language = detectLanguage(text, previous ? detectLanguage(previous.content) : "id");

  const handoffReply = async (answer: string) => {
    await store.saveMessage(conversation.id, { role: "assistant", content: answer });
    return { kind: "handoff" as const, text: answer };
  };

  // Once a person owns the conversation the bot stays out of it.
  if (conversation.status === "handoff") {
    return handoffReply(replies.waitingForHuman(language));
  }

  const handoffReason = detectHandoff(text);
  if (handoffReason) {
    const { ticketCode } = await startHandoff(store, conversation, {
      reason: handoffReason === "asked_for_human" ? "Customer asked for a person." : "Customer sounds upset.",
      lastMessage: text,
    });
    return handoffReply(replies.handoff(language, ticketCode));
  }

  const policies = await prefetchPolicies(deps, text);
  const result = streamModelReply(deps, { conversation, history, text, language, policies });
  return { kind: "model", result, language };
}

/**
 * The whole reply, every step's text. Small models often write a line before
 * they call a tool ("Sebentar, saya cek dulu"), and the web chat streams that
 * line too, but the result's `text` only holds the last step. Empty when the
 * last step has no text, since a "let me check" line alone is not an answer.
 */
export function replyText(steps: ReadonlyArray<{ text: string }>): string {
  if (!steps.at(-1)?.text.trim()) return "";
  return steps
    .map((step) => step.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Small local models skip the search tool now and then and answer policy
 * questions from memory. Handing them the closest sections up front keeps
 * those answers grounded; the tool is still there for follow-up searches.
 */
async function prefetchPolicies(deps: RespondDeps, text: string): Promise<PolicyExcerpt[]> {
  try {
    return await findPolicies(deps.store, deps.embed, text, PREFETCHED_POLICIES);
  } catch (error) {
    console.error("policy prefetch failed", error);
    return [];
  }
}

function streamModelReply(
  deps: RespondDeps,
  turn: {
    conversation: Conversation;
    history: StoredMessage[];
    text: string;
    language: Language;
    policies: PolicyExcerpt[];
  },
) {
  const { conversation, history, text, language, policies } = turn;
  const messages: ModelMessage[] = [
    ...history.map((m): ModelMessage => ({ role: m.role, content: m.content })),
    { role: "user", content: `${text}\n\n${languageReminder(language)}` },
  ];

  return streamText({
    model: deps.model,
    instructions: buildInstructions({ language, policies, now: deps.now?.() }),
    messages,
    tools: createSupportTools({
      store: deps.store,
      conversation,
      embed: deps.embed,
      lastUserMessage: text,
    }),
    stopWhen: isStepCount(MAX_STEPS),
    // On the last step, force an answer instead of yet another tool call.
    prepareStep: ({ stepNumber }) => (stepNumber === MAX_STEPS - 1 ? { toolChoice: "none" } : {}),
    experimental_transform: ticketStatusTransform({
      language,
      maxSteps: MAX_STEPS,
      listTicketCodes: () => deps.store.listTicketCodes(conversation.id),
    }),
    providerOptions: deps.providerOptions,
    onEnd: async ({ steps, toolCalls }) => {
      const answer = replyText(steps);
      if (!answer) return;
      await deps.store.saveMessage(conversation.id, {
        role: "assistant",
        content: answer,
        toolCalls: toolCalls.map((call) => call.toolName),
      });
    },
  });
}
