import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isNearBottom } from "@/lib/chatScroll";

describe("chat scroll & layout", () => {
  it("auto-scrolls only when user is at or near the bottom", () => {
    // At exact bottom
    expect(isNearBottom({ scrollHeight: 1200, scrollTop: 700, clientHeight: 500 })).toBe(true);
    // Within 80px threshold
    expect(isNearBottom({ scrollHeight: 1200, scrollTop: 640, clientHeight: 500 })).toBe(true);
    // Scrolled up > 80px -> do not yank user down
    expect(isNearBottom({ scrollHeight: 1200, scrollTop: 400, clientHeight: 500 })).toBe(false);
    // Short container with no overflow
    expect(isNearBottom({ scrollHeight: 400, scrollTop: 0, clientHeight: 500 })).toBe(true);
  });

  it("fits desktop viewport with independent chat and sidebar scrolling and stacks on narrow screens", () => {
    const css = readFileSync(path.resolve(process.cwd(), "src/app/globals.css"), "utf8");
    expect(css).toContain("height: 100dvh;");
    expect(css).toMatch(/\.messages\s*\{[^}]*overflow-y:\s*auto/s);
    expect(css).toMatch(/\.sidebar\s*\{[^}]*overflow-y:\s*auto/s);
    expect(css).toMatch(/@media\s*\(max-width:\s*920px\)[\s\S]*grid-template-columns:\s*1fr/);
  });
});
