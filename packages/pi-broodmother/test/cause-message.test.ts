import { describe, expect, it } from "vitest";

import { messageFor } from "../src/cause-message.js";

describe("messageFor", () => {
  it("returns the message of an Error", () => {
    expect(messageFor(new Error("boom"))).toBe("boom");
  });

  it.each([
    ["a string", "plain", "plain"],
    ["a number", 42, "42"],
    ["undefined", undefined, "undefined"],
    ["an object that is not an Error", { message: "x" }, "[object Object]"],
  ])("stringifies %s", (_label, value, expected) => {
    expect(messageFor(value)).toBe(expected);
    expect(messageFor(value)).toBe(String(value));
  });
});
