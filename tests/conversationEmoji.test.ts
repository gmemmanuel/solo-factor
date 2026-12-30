import { expect, it } from "vitest";
import { conversationEmoji, emojiCompletions } from "../src/app/conversationEmoji";

it("renders standard emoji aliases and leaves an unknown phrase alone", () => {
  expect(conversationEmoji("Thanks :+1: :wave: :factory_unknown:")).toBe("Thanks 👍 👋 :factory_unknown:");
});

it("preserves Markdown structure, code, link destinations, and escaped phrases", () => {
  const source = "> **:wave:** [hi](https://example.com/:wave:) `:wave:` \\:wave:\n\n```\n:wave:\n```";
  expect(conversationEmoji(source)).toBe(source.replace("**:wave:**", "**👋**"));
});
it("emoji completions follow the token at the caret and leave completed shortcodes and URLs alone", () => {
  expect(emojiCompletions("Go :roc rest", 7)).toMatchObject({ from: 3, to: 7, options: expect.arrayContaining([{ name: "rocket", emoji: "🚀" }]) });
  expect(emojiCompletions("Go :rockt rest", 7)).toMatchObject({ from: 3, to: 9 });
  expect(emojiCompletions("Go :rocket: rest", 7)).toBeNull();
  expect(emojiCompletions("Go :roc ", 8)).toBeNull();
  expect(emojiCompletions("https:", 6)).toBeNull();
});
