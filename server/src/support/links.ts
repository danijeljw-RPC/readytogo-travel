export interface TextPart { text: string; isLink: boolean }

/**
 * Splits a message into plain text and web addresses. An address is only a link when what it shows is where it
 * leads: one with a sign-in part ("https://bank.example@evil.example") or look-alike letters stays plain text.
 */
export function linkParts(message: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const match of message.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) {
    // Full stops and closing brackets after an address belong to the sentence.
    let text = match[0].replace(/[.,;:!?]+$/, "");
    if (text.endsWith(")") && !text.includes("(")) text = text.replace(/[).,;:!?]+$/, "");
    const url = URL.canParse(text) ? new URL(text) : null;
    const host = /^https?:\/\/([^/?#]*)/i.exec(text)?.[1]?.toLowerCase();
    if (!url || !host || host.replace(/:\d+$/, "") !== url.hostname || !/^[\x21-\x7e]+$/.test(text)) continue;
    if (match.index > end) parts.push({ text: message.slice(end, match.index), isLink: false });
    parts.push({ text, isLink: true });
    end = match.index + text.length;
  }
  if (end < message.length) parts.push({ text: message.slice(end), isLink: false });
  return parts;
}
