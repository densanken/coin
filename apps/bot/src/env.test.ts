import { expect, it } from "vitest";
import { parseDiscordIds } from "./env.js";

it("カンマ区切りの ID を読み、前後の空白は無視する", () => {
  expect(parseDiscordIds("IDS", " 123, 456 ,,789")).toEqual(
    new Set(["123", "456", "789"])
  );
});

it("空ならエラーにする", () => {
  expect(() => parseDiscordIds("IDS", undefined)).toThrow("IDS is not set");
  expect(() => parseDiscordIds("IDS", " , ")).toThrow("IDS is not set");
});

it("数字でない ID はエラーにする", () => {
  expect(() => parseDiscordIds("IDS", "123,abc")).toThrow("abc");
});
