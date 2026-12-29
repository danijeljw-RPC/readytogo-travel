import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as bookings from "../src/email/bookings.ts";
import * as messages from "../src/email/messages.ts";
import { page, pagePath, samples } from "../scripts/email-previews.ts";

describe("the email previews", () => {
  it("match what is really sent", () => {
    expect(readFileSync(pagePath, "utf8") === page(), "Run: npm run emails").toBe(true);
  });

  it("include every email", () => {
    const makers = Object.keys({ ...bookings, ...messages }).filter((name) => name.endsWith("Email"));
    const source = readFileSync(`${import.meta.dirname}/../scripts/email-previews.ts`, "utf8");
    for (const maker of makers) expect(source).toContain(`${maker}(`);
    expect(new Set(samples.map(({ id }) => id)).size).toBe(samples.length);
  });
});
