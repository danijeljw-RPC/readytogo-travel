import type { SendResult } from "../lib/queue.ts";
import { type Email, renderHtml, renderText } from "./layout.ts";

export type SendAnEmail = (email: Email) => Promise<SendResult>;

const from = { email: "no-reply@readytogo.travel", name: "Ready To Go Travel" };
/** A mailbox that people read. */
const replyTo = "support@readytogo.travel";

/** Trying these again would fail the same way. */
const permanent = new Set(["E_VALIDATION_ERROR", "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_SUPPRESSED", "E_CONTENT_TOO_LARGE"]);
/** Set aside for tests and examples. Nothing arrives there, and bounces would harm our standing with mail providers. */
const reserved = /[@.](example\.(com|net|org)|example|test|invalid|localhost)$/i;

/** Sends through Cloudflare Email Service. */
export const emailSender = (binding: SendEmail, { isDemo = false } = {}): SendAnEmail => async (email) => {
  if (!isDemo && reserved.test(email.to)) return { sent: false, retryable: false, errorCode: "recipient_address_reserved" };
  try {
    const { messageId } = await binding.send({ to: email.to, from, replyTo, subject: email.subject, html: renderHtml(email), text: renderText(email) });
    return { sent: true, reference: messageId };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "E_UNKNOWN";
    // The message can repeat the address, so only the code is logged.
    console.error(JSON.stringify({ message: "email could not be sent", code }));
    return { sent: false, retryable: !permanent.has(code), errorCode: code.toLowerCase().replace(/^e_/, "email_") };
  }
};
