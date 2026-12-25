import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import InPublic from "@/app/(public)/not-found";
import InWorkspace from "@/app/(workspace)/not-found";
import NoSuchAddress from "@/app/not-found";

/** A page has one <main>. Both layouts bring theirs, and an address that no layout knows has none around it. */
describe("the page that says nothing is here", () => {
  const html = (page: () => unknown) => renderToStaticMarkup(createElement(page as () => null));

  it("stands in the <main> of the layout it is shown in", () => {
    for (const page of [InPublic, InWorkspace]) expect(html(page)).not.toContain("<main");
  });

  it("brings its own <main> to an address that no layout knows, with the same words", () => {
    const page = html(NoSuchAddress);
    expect(page.match(/<main\b/g)).toHaveLength(1);
    expect(page).toContain(html(InPublic));
    expect(html(InWorkspace)).toBe(html(InPublic));
    expect(page).toContain("404 · not found");
    expect(page).toContain('href="/explore"');
  });
});
