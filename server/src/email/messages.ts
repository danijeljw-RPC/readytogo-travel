import type { BookingChangeMessage, SendBookingChange } from "../booking/change-messages.ts";
import type { Difference } from "../booking/versions.ts";
import type { Db } from "../lib/db.ts";
import type { SendSupportMessage, SupportMessage } from "../support/notifications.ts";
import type { Email } from "./layout.ts";
import type { SendAnEmail } from "./send.ts";

export const codeMinutes = 10;

export const passwordCodeEmail = (to: string, code: string): Email => ({
  to, subject: "Reset your password", paragraphs: ["Enter this code to choose a new password."], code,
  closing: [`It works for ${codeMinutes} minutes. If you did not ask for it, ignore this email and your password stays the same.`],
});
export const addressCodeEmail = (to: string, code: string): Email => ({
  to, subject: "Confirm your email address", paragraphs: ["Enter this code to confirm your email address."], code,
  closing: [`It works for ${codeMinutes} minutes. If you did not ask for it, ignore this email.`],
});
export const passwordChangedEmail = (to: string): Email => ({
  to, subject: "Your password was changed",
  paragraphs: ["The password for your Ready To Go Travel account was changed, and every device was signed out.",
    "If this was not you, reset your password now."],
});

export function supportEmail({ recipientEmail, template, payload }: SupportMessage, siteUrl: string): Email {
  const { contactName, guestToken, isGuest, isFromSupport } = payload;
  // Anyone can type any address and name into the public form, so a guest's name is never repeated to it.
  const hello = isGuest ? "Hello," : `Hi ${contactName},`;
  const link = guestToken ? { button: { label: "Open your request", url: `${siteUrl}/support/#${guestToken}` } } : {};
  const whereToRead = isGuest ? "Open your request with the link we emailed you" : "Sign in to Ready To Go Travel";
  const email = (subject: string, ...paragraphs: string[]): Email => ({ to: recipientEmail, subject, paragraphs: [hello, ...paragraphs], ...link });
  switch (template) {
    case "SupportTicketAcknowledgementGuest":
      return { ...email("We have your request", "Thanks for getting in touch. We will email you when we reply."),
        closing: ["Keep this email. Anyone with the link can read and answer your request, and it works for 30 days."] };
    case "SupportTicketAcknowledgementCustomer":
      return email("We have your request", "Thanks for getting in touch. We will email you when we reply.");
    case "SupportTicketMessageAdded":
      return isFromSupport ? email("We have replied to your request", `${whereToRead} to read our reply.`)
        : email("We have your message", "We will email you when we reply.");
    case "SupportTicketClosed":
      return email("Your request is closed", `${whereToRead} if you still need help. Sending a message opens your request again.`);
    case "SupportGuestLinkRotated":
      return { ...email("Your new link", "Use this link to open your request. Earlier links no longer work."),
        closing: ["Anyone with the link can read and answer your request, and it works for 30 days."] };
  }
}
export const supportSender = (send: SendAnEmail, siteUrl: string): SendSupportMessage => (message) => send(supportEmail(message, siteUrl));

const changes: Record<string, string> = {
  schedule: "The flight times have changed.", itinerary: "The flights in your booking have changed.", airport: "An airport has changed.",
  "flight-number": "A flight number has changed.", room: "The room has changed.", inclusion: "What is included in your stay has changed.",
  policy: "The cancellation terms have changed.", relocation: "The hotel has changed.", status: "The status of your booking has changed.",
};

export function bookingChangeEmail(to: string, message: BookingChangeMessage, booked: string | null): Email {
  const { product, flags, diff } = message.payload as { product: "Hotel" | "Flight"; flags: string[]; diff: Difference[] };
  const isCancelled = diff.some(({ path, newValue }) => path === "status" && newValue === "Cancelled");
  const what = flags.flatMap((flag) => changes[flag] ?? []);
  return {
    to, subject: isCancelled ? "Your booking has been cancelled" : `Your ${product === "Hotel" ? "stay" : "flight"} has changed`,
    paragraphs: [
      ...(booked ? [`You booked: ${booked}`] : []),
      ...(isCancelled ? [] : what.length > 0 ? what : ["Some details of your booking have changed."]),
      "Sign in to Ready To Go Travel to see your booking or ask for help.",
    ],
  };
}

/** Customers are written to at the address they sign in with. */
export const bookingChangeSender = (send: SendAnEmail, db: Db): SendBookingChange => async (message) => {
  const account = await db.one<{ email: string }>(
    `select u.email from consumer.customers c join auth."user" u on u.id = c.subject where c.id = $1`, [message.customerId]);
  if (!account) return { sent: false, retryable: false, errorCode: "customer_email_unavailable" };
  const booked = await db.one<{ detail: string }>(
    `select r.product_detail as detail
       from booking.component_bookings c
       join booking.checkout_revisions v on v.checkout_session_id = c.checkout_session_id
       join booking.checkout_revision_components r on r.checkout_revision_id = v.id and r.offer_id = c.offer_id
      where c.id = $1 order by v.number desc limit 1`, [message.componentBookingId]);
  return send(bookingChangeEmail(account.email, message, booked?.detail ?? null));
};
