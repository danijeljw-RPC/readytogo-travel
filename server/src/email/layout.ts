import { html } from "hono/html";

export interface Email {
  to: string;
  subject: string;
  paragraphs: string[];
  /** Shown large, to be typed in somewhere else. */
  code?: string;
  button?: { label: string; url: string };
  /** After the code or button. */
  closing?: string[];
}

const font = "font-family:'Avenir Next','Segoe UI',Helvetica,Arial,sans-serif";
const paragraph = (text: string) => html`<p style="margin:0 0 16px;font-size:16px;line-height:24px">${text}</p>`;

export const renderHtml = ({ subject, paragraphs, code, button, closing = [] }: Email): string => String(html`<!DOCTYPE html>
<html lang="en-AU">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:24px 12px;background:#eef9ff;color:#071a35;${font}">
<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto">
<tr><td style="padding:0 0 16px;font-size:20px;font-weight:800">Ready To Go Travel</td></tr>
<tr><td style="padding:28px 24px 12px;background:#ffffff;border:3px solid #0a1f38;border-radius:18px">
<h1 style="margin:0 0 16px;font-size:26px;line-height:32px">${subject}</h1>
${paragraphs.map(paragraph)}
${code ? html`<p style="margin:0 0 16px;font-size:32px;line-height:40px;font-weight:800;letter-spacing:4px">${code}</p>` : ""}
${button ? html`<p style="margin:0 0 20px"><a href="${button.url}" style="display:inline-block;padding:14px 22px;background:#0f62c4;border:3px solid #0a1f38;border-radius:10px;color:#ffffff;font-size:16px;font-weight:700;text-decoration:none">${button.label}</a></p>` : ""}
${closing.map(paragraph)}
</td></tr>
</table>
</body>
</html>`);

export const renderText = ({ subject, paragraphs, code, button, closing = [] }: Email): string =>
  [subject, ...paragraphs, ...(code ? [code] : []), ...(button ? [`${button.label}: ${button.url}`] : []), ...closing, "Ready To Go Travel"].join("\n\n");
