import { expect, it } from "vitest";
import { seal, unseal } from "../src/lib/protect.ts";

it("refuses a sealed text whose authentication tag was cut short", () => {
  const sealed = seal("key", "test", "owner", { name: "Marlowe" });
  expect(unseal(["key"], "test", "owner", sealed)).toEqual({ name: "Marlowe" });
  const short = Buffer.from(sealed, "base64").subarray(0, 12 + 4).toString("base64");
  expect(() => unseal(["key"], "test", "owner", short)).toThrow("Invalid authentication tag length");
});
