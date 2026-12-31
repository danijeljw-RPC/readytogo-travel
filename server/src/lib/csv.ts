/** A spreadsheet runs a cell that starts with one of these as a formula, unless a quotation mark is before it. */
const cell = (value: string | number): string => {
  const text = typeof value === "string" && /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** A CSV file. The mark at its start tells Excel that it is UTF-8. */
export const csv = (headings: readonly string[], rows: readonly (readonly (string | number)[])[]): string =>
  `\ufeff${[headings, ...rows].map((cells) => `${cells.map(cell).join(",")}\r\n`).join("")}`;
