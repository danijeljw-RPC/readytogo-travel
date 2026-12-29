import { html } from "hono/html";
import { english, type Words } from "../lib/words.ts";

/** One line of a booking's details. */
export interface Fact { label: string; value: string | string[] }

export interface Email {
  to: string;
  /** The language it is written in. */
  words?: Words;
  subject: string;
  paragraphs: string[];
  facts?: Fact[];
  /** Shown large, to be typed in somewhere else. */
  code?: string;
  button?: { label: string; url: string };
  /** After the code or button. */
  closing?: string[];
}

const font = "font-family:'Avenir Next','Segoe UI',Helvetica,Arial,sans-serif";
const company = "RePass Cloud Pty Ltd";
const companyNumbers = "ABN 74 642 243 801, ACN 642 243 801";
export const contact = "support@readytogo.travel";
const paragraph = (text: string) => html`<p style="margin:0 0 16px;font-size:16px;line-height:24px">${text}</p>`;

const lines = (value: Fact["value"]) => (Array.isArray(value) ? value : [value]);
const cell = "display:block;font-size:16px;line-height:24px";
const factTable = (facts: Fact[]) => html`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border-top:1px solid #c5d8e6">
${facts.map(({ label, value }) => html`<tr><td style="padding:10px 0;border-bottom:1px solid #c5d8e6;overflow-wrap:anywhere">
<span style="display:block;font-size:14px;line-height:20px;color:#4a5f78">${label}</span>
${lines(value).map((line) => html`<span style="${cell};font-weight:600">${line}</span>`)}</td></tr>`)}
</table>`;

export const renderHtml = ({ words = english, subject, paragraphs, facts = [], code, button, closing = [] }: Email): string => String(html`<!DOCTYPE html>
<html lang="${words.locale}" dir="${words.direction}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:24px 12px;background:#eef9ff;color:#071a35;${font}">
<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto">
<tr><td style="padding:0 0 16px;font-size:20px;font-weight:800">Ready To Go Travel</td></tr>
<tr><td style="padding:28px 24px 12px;background:#ffffff;border:3px solid #0a1f38;border-radius:18px">
<h1 style="margin:0 0 16px;font-size:26px;line-height:32px">${subject}</h1>
${paragraphs.map(paragraph)}
${facts.length > 0 ? factTable(facts) : ""}
${code ? html`<p style="margin:0 0 16px;font-size:32px;line-height:40px;font-weight:800;letter-spacing:4px">${code}</p>` : ""}
${button ? html`<p style="margin:0 0 20px"><a href="${button.url}" style="display:inline-block;padding:14px 22px;background:#0f62c4;border:3px solid #0a1f38;border-radius:10px;color:#ffffff;font-size:16px;font-weight:700;text-decoration:none">${button.label}</a></p>` : ""}
${closing.map(paragraph)}
</td></tr>
<tr><td style="padding:16px 4px 0;font-size:13px;line-height:20px;color:#4a5f78">${company}<br>${companyNumbers}<br><a href="mailto:${contact}" style="color:#0f4f9e">${contact}</a></td></tr>
</table>
</body>
</html>`);

export const renderText = ({ subject, paragraphs, facts = [], code, button, closing = [] }: Email): string =>
  [subject, ...paragraphs, ...(facts.length > 0 ? [facts.map(({ label, value }) => `${label}: ${lines(value).join("\n  ")}`).join("\n")] : []), ...(code ? [code] : []), ...(button ? [`${button.label}: ${button.url}`] : []), ...closing, `Ready To Go Travel\n${company}\n${companyNumbers}\n${contact}`].join("\n\n");
