import { words as plain } from "../admin/layout.ts";
import type { PayoutReview, SendPayoutCode } from "../rewards/payouts.ts";
import type { ClaimMessage, SendEsimClaim } from "../esim/claims.ts";
import type { UsageNews } from "../esim/usage-news.ts";
import type { SendStaffAlert, StaffAlert } from "../support/alerts.ts";
import { english, type Words, wordsIn } from "../lib/words.ts";
import type { SendSupportMessage, SupportMessage, SupportTemplate } from "../support/notifications.ts";
import { contact, type Email, type Fact } from "./layout.ts";
import type { SendAnEmail } from "./send.ts";

export const codeMinutes = 10;

const write = (words: Words, make: (t: Words["t"]) => Email): Email => ({ ...make(words.t), words });

export const passwordCodeEmail = (to: string, code: string, words = english): Email => write(words, (t) => ({
  to, subject: t`Reset your password`, paragraphs: [t`Enter this code to choose a new password.`], code,
  closing: [t`It works for ${codeMinutes} minutes. If you did not ask for it, ignore this email and your password stays the same.`],
}));
export const addressCodeEmail = (to: string, code: string, words = english): Email => write(words, (t) => ({
  to, subject: t`Confirm your email address`, paragraphs: [t`Enter this code to confirm your email address.`], code,
  closing: [t`It works for ${codeMinutes} minutes. If you did not ask for it, ignore this email.`],
}));
export const passwordChangedEmail = (to: string, words = english): Email => write(words, (t) => ({
  to, subject: t`Your password was changed`,
  paragraphs: [t`The password for your Ready To Go Travel account was changed, and every device was signed out.`,
    t`If this was not you, reset your password now.`],
}));

export const accountExistsEmail = (to: string, words = english): Email => write(words, (t) => ({
  to, subject: t`You already have an account`,
  paragraphs: [t`Someone tried to sign up to Ready To Go Travel with this email address, which already has an account.`,
    t`If it was you, sign in with your password, or reset it if you have forgotten it.`],
  closing: [t`If it was not you, ignore this email. Nothing has changed.`],
}));

export const twoStepOnEmail = (to: string, words = english): Email => write(words, (t) => ({
  to, subject: t`Two-step sign-in is on`,
  paragraphs: [t`Your account now asks for a code from your authenticator app each time you sign in.`,
    t`If this was not you, reset your password now and reply to this email.`],
}));
export const backupCodeUsedEmail = (to: string, words = english): Email => write(words, (t) => ({
  to, subject: t`A backup code was used`,
  paragraphs: [t`Someone signed in to your account with your password and one of your backup codes. That code no longer works.`,
    t`If this was not you, reset your password now and reply to this email.`],
}));

/** Where a payout goes, masked. The marks keep hidden parts in place when the text around them runs from right to left. */
const recipientFact = ({ t, direction }: Words, { channel, recipient }: PayoutReview): Fact => ({
  label: t`Recipient`, value: [channel, recipient.name, recipient.account].map((line) => (direction === "rtl" ? `\u2068${line}\u2069` : line)),
});
const payoutFacts = (words: Words, payout: PayoutReview): Fact[] => [{ label: words.t`Amount`, value: words.money("AUD", payout.amount) }, recipientFact(words, payout)];
export const payoutCodeEmail = (to: string, code: string, review: PayoutReview, words = english): Email => write(words, (t) => ({
  to, subject: t`Confirm your payout`, paragraphs: [t`Enter this code to have your points paid out as shown here.`],
  facts: payoutFacts(words, review), code,
  closing: [t`It works for ${codeMinutes} minutes.`, t`If this was not you, reset your password now and reply to this email.`],
}));
export const payoutRequestedEmail = (to: string, payout: PayoutReview, words = english): Email => write(words, (t) => ({
  to, subject: t`We have your payout request`, paragraphs: [t`We will check it and email you again when it is decided.`],
  facts: [
    { label: t`Points`, value: words.number(payout.points) }, { label: t`Fee`, value: words.money("AUD", payout.fee) },
    ...payoutFacts(words, payout),
  ],
  closing: [t`If this was not you, reset your password now and reply to this email.`],
}));

export const payoutPaidEmail = (to: string, payout: PayoutReview, words = english): Email => write(words, (t) => ({
  to, subject: t`Your payout has been paid`, paragraphs: [t`We have paid out your points. The money may take a few days to arrive.`],
  facts: payoutFacts(words, payout), closing: [t`Reply to this email if you need help.`],
}));
export const pointsTermsEmail = (to: string, words = english): Email => write(words, (t) => ({
  to, subject: t`The terms for your points have changed`, paragraphs: [t`You can read the new terms in your account, under Points.`],
  closing: [t`Reply to this email if you need help.`],
}));
/** A closed account has no balance for the points to go back to. `isLost` when they were taken as the payout ended, and not with the closing. */
interface Closed { isLost: boolean }
const notPaid = (t: Words["t"], closed: Closed | null) => (closed ? t`No money was paid out.` : t`No money was paid out, and your points are back in your balance.`);
const notPaidFacts = (words: Words, payout: PayoutReview, closed: Closed | null): Fact[] =>
  [...payoutFacts(words, payout), ...(closed?.isLost ? [{ label: words.t`Points lost`, value: words.number(payout.points) }] : [])];
export const payoutRejectedEmail = (to: string, payout: PayoutReview, words = english, closed: Closed | null = null): Email => write(words, (t) => ({
  to, subject: t`We could not approve your payout request`, paragraphs: [notPaid(t, closed)],
  facts: notPaidFacts(words, payout, closed), closing: [t`Reply to this email if you need help.`],
}));
export const payoutFailedEmail = (to: string, payout: PayoutReview, words = english, closed: Closed | null = null): Email => write(words, (t) => ({
  to, subject: t`Your payout did not go through`, paragraphs: [notPaid(t, closed)],
  facts: notPaidFacts(words, payout, closed), closing: [t`Reply to this email if you need help.`],
}));

export function supportEmail({ recipientEmail, template, payload, locale }: SupportMessage, siteUrl: string): Email {
  const { contactName, guestToken, isGuest, isFromSupport } = payload;
  // Guests write to us from the public form, which is in English.
  if (isGuest) return guestSupportEmail(recipientEmail, template, isFromSupport, guestToken, siteUrl);
  return write(wordsIn(locale ?? english.locale), (t) => {
    const email = (subject: string, ...paragraphs: string[]): Email => ({ to: recipientEmail, subject, paragraphs: [t`Hi ${contactName},`, ...paragraphs] });
    switch (template) {
      case "SupportTicketMessageAdded":
        return isFromSupport ? email(t`We have replied to your request`, t`Sign in to Ready To Go Travel to read our reply.`)
          : email(t`We have your message`, t`We will email you when we reply.`);
      case "SupportTicketClosed":
        return email(t`Your request is closed`, t`Sign in to Ready To Go Travel if you still need help. You can reply until your request is locked, usually 48 hours after it was closed. After that, send us a new one.`);
      default:
        return email(t`We have your request`, t`Thanks for getting in touch. We will email you when we reply.`);
    }
  });
}

function guestSupportEmail(to: string, template: SupportTemplate, isFromSupport: boolean | undefined, guestToken: string | undefined, siteUrl: string): Email {
  const link = guestToken ? { button: { label: "Open your request", url: `${siteUrl}/support/#${guestToken}` } } : {};
  const theLink = "Open your request with the link we emailed you";
  // Anyone can type any address and name into the public form, so a guest's name is never repeated to it.
  const email = (subject: string, ...paragraphs: string[]): Email => ({ to, subject, paragraphs: ["Hello,", ...paragraphs], ...link });
  switch (template) {
    case "SupportTicketMessageAdded":
      return isFromSupport ? email("We have replied to your request", `${theLink} to read our reply.`)
        : email("We have your message", "We will email you when we reply.");
    case "SupportTicketClosed":
      return email("Your request is closed", `${theLink} if you still need help. You can reply until your request is locked, usually 48 hours after it was closed. After that, send us a new one.`);
    case "SupportGuestLinkRotated":
      return { ...email("Your new link", "Use this link to open your request. Earlier links no longer work."),
        closing: ["Anyone with the link can read and answer your request, and it works for 30 days."] };
    default:
      return { ...email("We have your request", "Thanks for getting in touch. We will email you when we reply."),
        closing: ["Keep this email. Anyone with the link can read and answer your request, and it works for 30 days."] };
  }
}
/** Nothing in these installs an eSIM: an email can be read by others, and passed on. */
export const esimClaimEmail = (to: string, message: ClaimMessage, words = english): Email => write(words, (t) => (message.kind === "Link" ? {
  to, subject: t`You have been sent an eSIM`, paragraphs: [t`Someone you travel with has sent you an eSIM from Ready To Go Travel. Open the link on the phone that will use it.`],
  facts: [{ label: t`Plan`, value: message.plan }], button: { label: t`Get your eSIM`, url: message.url },
  closing: [t`We will email you a code when you open it. If you did not expect this, ignore this email.`],
} : {
  to, subject: t`Your code for your eSIM`, paragraphs: [t`Enter this code to see how to install your eSIM.`], code: message.code,
  closing: [t`It works for ${codeMinutes} minutes. If you did not ask for it, ignore this email.`],
}));
/** Keeps a number next to its unit when the text around them runs from right to left. */
const together = ({ direction }: Words, text: string): string => (direction === "rtl" ? `\u2068${text}\u2069` : text);
const dataText = (words: Words, bytes: number): string => together(words, bytes >= 1e9 ? `${Math.floor(bytes / 1e8) / 10} GB` : `${Math.floor(bytes / 1e6)} MB`);
/** Times are in UTC: nobody knows where the traveller is now. */
const usageFacts = (words: Words, { plan, remainingBytes, initialBytes, isUnlimited, endsAt }: UsageNews): Fact[] => [
  { label: words.t`Plan`, value: plan },
  ...(remainingBytes !== null && isUnlimited !== true ? [{ label: words.t`Data left`, value: initialBytes === null ? dataText(words, remainingBytes) : words.t`${dataText(words, remainingBytes)} of ${dataText(words, initialBytes)}` }] : []),
  ...(endsAt ? [{ label: words.t`Ends`, value: together(words, `${words.dateTime(endsAt.toISOString())} UTC`) }] : []),
];
const usageClosing = (t: Words["t"]) => [t`You asked us for this reminder. You can switch it off on the page of your eSIM.`];
export const esimLowDataEmail = (to: string, news: UsageNews, url: string, words = english): Email => write(words, (t) => ({
  to, subject: news.remainingBytes === 0 ? t`Your eSIM has no data left` : t`Your eSIM is running low on data`, paragraphs: [], facts: usageFacts(words, news),
  button: { label: t`Open your eSIM`, url }, closing: usageClosing(t),
}));
export const esimEndingEmail = (to: string, news: UsageNews, url: string, words = english): Email => write(words, (t) => ({
  to, subject: t`Your eSIM plan ends soon`, paragraphs: [], facts: usageFacts(words, news), button: { label: t`Open your eSIM`, url }, closing: usageClosing(t),
}));
export const esimClaimSender = (send: SendAnEmail): SendEsimClaim => (to, message, locale) => send(esimClaimEmail(to, message, wordsIn(locale)));
export const payoutCodeSender = (send: SendAnEmail): SendPayoutCode => (to, code, review, locale) => send(payoutCodeEmail(to, code, review, wordsIn(locale)));
const total = (items: { count: number }[]) => items.reduce((sum, { count }) => sum + count, 0);
const newOf = (count: number, name: string) => `${count} new ${name}${count === 1 ? "" : "s"}`;
const counted = (name: string, count: number) => (count === 1 ? name : `${count} × ${name}`);
/** Says what is new for staff, never who it is about. */
export function staffAlertEmail({ requests, problems, payouts, waitingPayouts, isEsimBalanceLow }: StaffAlert, staffUrl: string): Email {
  const [requestCount, problemCount] = [total(requests), total(problems)];
  const news = [
    { count: requestCount, text: newOf(requestCount, "support request"), path: "/staff/support" }, { count: problemCount, text: newOf(problemCount, "problem case"), path: "/staff/problem-cases" },
    { count: payouts, text: newOf(payouts, "payout request"), path: "/staff/payouts" }, { count: waitingPayouts, text: `${waitingPayouts} payout${waitingPayouts === 1 ? "" : "s"} still open`, path: "/staff/payouts" },
    { count: isEsimBalanceLow ? 1 : 0, text: "low eSIM balance", path: "/staff/esims/funds" },
  ].filter(({ count }) => count > 0);
  const list = new Intl.ListFormat("en-AU").format(news.map(({ text }) => text));
  const subject = list.charAt(0).toUpperCase() + list.slice(1);
  const path = new Set(news.map((item) => item.path)).size === 1 ? news[0]!.path : "/";
  return {
    to: contact, subject, paragraphs: [],
    facts: [
      ...(requestCount > 0 ? [{ label: "Support requests",
        value: requests.map(({ category, isUrgent, count }) => counted(`${plain(category)}${isUrgent ? " (urgent)" : ""}`, count)) }] : []),
      ...(problemCount > 0 ? [{ label: "Problem cases", value: problems.map(({ reason, count }) => counted(plain(reason), count)) }] : []),
      ...(payouts > 0 ? [{ label: "Payout requests", value: String(payouts) }] : []),
      ...(waitingPayouts > 0 ? [{ label: "Payouts still open", value: String(waitingPayouts) }] : []),
      ...(isEsimBalanceLow ? [{ label: "eSIM Go", value: "Low balance" }] : []),
    ],
    button: { label: "Open the staff site", url: staffUrl + path },
  };
}
export const alertSender = (send: SendAnEmail, staffUrl: string): SendStaffAlert => (alert) => send(staffAlertEmail(alert, staffUrl));

export const supportSender = (send: SendAnEmail, siteUrl: string): SendSupportMessage => (message) => send(supportEmail(message, siteUrl));
