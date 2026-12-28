// Which highlight of the source a mark clicked in Reading view is.
import { describe, it, expect } from "vitest";
import { highlightOfMark, markOfHighlight, rememberSection, sourcePathOf } from "../src/utils/renderedHighlights";
import { parseHighlights } from "../src/utils/highlights";
import { createObsidianWindow, renderHtml } from "./dom-helpers.js";

const window = createObsidianWindow();

function section(html, lineStart, lineEnd, sourcePath = "note.md") {
    const el = window.document.createElement("div");
    renderHtml(el, html);
    rememberSection(el, { sourcePath, getSectionInfo: () => ({ text: "", lineStart, lineEnd }) });
    return el;
}
const lineOf = (mark, raw) => highlightOfMark(mark, raw)?.id;

describe("the highlight behind a rendered mark", () => {
    const raw = "==same== and ==same==\n\n==same== **x** ==🟢a *b* [[t|c]][^1]==\n\n[^1]: note";

    it("tells repeats apart by section and by place", () => {
        const one = section("<p><mark>same</mark> and <mark>same</mark></p>", 0, 0);
        const two = section("<p><mark>same</mark></p>", 2, 2);
        expect([...one.querySelectorAll("mark")].map((m) => lineOf(m, raw))).toEqual(["0:0", "0:1"]);
        expect(lineOf(two.querySelector("mark"), raw)).toBe("2:0");
    });

    it("reads through formatting, links, colour and the footnote's number", () => {
        const el = section(
            '<p><mark>same</mark> <mark>a <em>b</em> <a>c</a><sup class="footnote-ref"><a>1</a></sup></mark></p>',
            2,
            2
        );
        const mark = el.querySelectorAll("mark")[1];
        expect(lineOf(mark, raw)).toBe("2:1");
        expect(markOfHighlight(el, parseHighlights(raw).highlights[3], raw)).toBe(mark);
    });

    it("leaves an embedded note's marks to that note", () => {
        const outer = section("<p><mark>same</mark></p>", 2, 2);
        const inner = section("<p><mark>same</mark></p>", 0, 0, "other.md");
        outer.prepend(inner);
        expect(sourcePathOf(inner.querySelector("mark"))).toBe("other.md");
        expect(lineOf(inner.querySelector("mark"), "==same==")).toBe("0:0");
        expect(lineOf(outer.querySelectorAll("mark")[1], raw)).toBe("2:0");
    });

    it("does not guess where it cannot tell", () => {
        const el = window.document.createElement("div");
        renderHtml(el, "<p><mark>same</mark> <mark>a b c</mark></p>");
        const [same, once] = el.querySelectorAll("mark");
        expect(highlightOfMark(same, raw)).toBeNull();
        expect(lineOf(once, raw)).toBe("2:1");
    });
});
