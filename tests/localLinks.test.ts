import { describe, expect, it } from "vitest";
import { linkLocalPaths, localPathOf } from "../src/app/localLinks.js";

describe("links to files on this machine in inbox text", () => {
  const path = "/Users/g/Documents/acme-planning/Tickets/APP-1186 - A user can train/mockups/APP-1186 V2.html";
  it("makes a mockup path with spaces parse as a link", () => {
    expect(linkLocalPaths(`V2: [APP-1186 V2](${path}). Your changes`)).toBe(`V2: [APP-1186 V2](<${path}>). Your changes`);
  });
  it("leaves web links, paths without spaces and other text alone", () => {
    const text = "[pr](https://github.com/x/y/pull/1) [a](/Users/g/a.html) [route](/plugins/x y) plain (a b)";
    expect(linkLocalPaths(text)).toBe(text);
  });
  it("reads the file a rendered link points at", () => {
    expect(localPathOf(encodeURI(path))).toBe(path);
    expect(localPathOf(`file://${encodeURI(path)}`)).toBe(path);
    expect(localPathOf("/Users/g/a.html#top")).toBe("/Users/g/a.html");
  });
  it("ignores web links, app routes and traversal", () => {
    expect(localPathOf("https://example.com/Users/x")).toBeNull();
    expect(localPathOf("/plugins/solo-factor/inbox")).toBeNull();
    expect(localPathOf("/Users/g/../../etc/passwd")).toBeNull();
    expect(localPathOf(null)).toBeNull();
  });
});
