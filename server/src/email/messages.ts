import { words } from "../admin/layout.ts";
import type { SendStaffAlert, StaffAlert } from "../support/alerts.ts";
import type { SendSupportMessage, SupportMessage } from "../support/notifications.ts";
import { contact, type Email } from "./layout.ts";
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

export const accountExistsEmail = (to: string): Email => ({
  to, subject: "You already have an account",
  paragraphs: ["Someone tried to sign up to Ready To Go Travel with this email address, which already has an account.",
    "If it was you, sign in with your password, or reset it if you have forgotten it."],
  closing: ["If it was not you, ignore this email. Nothing has changed."],
});

export const twoStepOnEmail = (to: string): Email => ({
  to, subject: "Two-step sign-in is on",
  paragraphs: ["Your staff account now asks for a code from your authenticator app each time you sign in.",
    "If this was not you, reset your password now and tell another member of the team."],
});
export const backupCodeUsedEmail = (to: string): Email => ({
  to, subject: "A backup code was used",
  paragraphs: ["Someone signed in to your account with your password and one of your backup codes. That code no longer works.",
    "If this was not you, reset your password now and reply to this email."],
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
const total = (items: { count: number }[]) => items.reduce((sum, { count }) => sum + count, 0);
const newOf = (count: number, name: string) => `${count} new ${name}${count === 1 ? "" : "s"}`;
const counted = (name: string, count: number) => (count === 1 ? name : `${count} × ${name}`);
/** Says what is new for staff, never who it is about. */
export function staffAlertEmail({ requests, problems }: StaffAlert, staffUrl: string): Email {
  const [requestCount, problemCount] = [total(requests), total(problems)];
  const subject = [
    ...(requestCount > 0 ? [newOf(requestCount, "support request")] : []), ...(problemCount > 0 ? [newOf(problemCount, "problem case")] : []),
  ].join(" and ");
  const path = problemCount === 0 ? "/staff/support" : requestCount === 0 ? "/staff/problem-cases" : "/";
  return {
    to: contact, subject, paragraphs: [],
    facts: [
      ...(requestCount > 0 ? [{ label: "Support requests",
        value: requests.map(({ category, isUrgent, count }) => counted(`${words(category)}${isUrgent ? " (urgent)" : ""}`, count)) }] : []),
      ...(problemCount > 0 ? [{ label: "Problem cases", value: problems.map(({ reason, count }) => counted(words(reason), count)) }] : []),
    ],
    button: { label: "Open the staff site", url: staffUrl + path },
  };
}
export const alertSender = (send: SendAnEmail, staffUrl: string): SendStaffAlert => (alert) => send(staffAlertEmail(alert, staffUrl));

export const supportSender = (send: SendAnEmail, siteUrl: string): SendSupportMessage => (message) => send(supportEmail(message, siteUrl));
