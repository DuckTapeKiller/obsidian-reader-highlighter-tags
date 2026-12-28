// Annotations are footnotes. These are the shapes they take in a note, as
// Obsidian 1.16 renders them.
import { describe, it, expect } from "vitest";
import {
    addFootnoteToRaw,
    annotatedHighlightAt,
    locateHighlight,
    parseFootnoteRefs,
    parseFootnotes,
    parseHighlights,
    removeFootnoteFromRaw,
    updateFootnoteInRaw,
    updateHighlightAnnotationInRaw,
} from "../src/utils/highlights";

const first = (raw) => parseHighlights(raw).highlights[0];
const annotate = (raw, text, id) => updateHighlightAnnotationInRaw(raw, first(raw), text, id);

describe("reading a footnote", () => {
    const textOf = (raw, id = "1") => parseFootnotes(raw).get(id)?.text;

    it("takes in the lines straight below it", () => {
        expect(textOf("A[^1].\n\n[^1]: one\ntwo\n")).toBe("one\ntwo");
    });
    it("takes in indented paragraphs and lists, without their indentation", () => {
        expect(textOf("[^1]: one\n    two\n\n    - three\n\t- four\n")).toBe("one\ntwo\n\n- three\n- four");
    });
    it("ends at a blank line followed by text of the note", () => {
        expect(textOf("[^1]: one\n\nThe note goes on.\n")).toBe("one");
        expect(textOf("[^1]: one\n\n  Two spaces are not enough.\n")).toBe("one");
    });
    it.each(["# Heading", "> quote", "- item", "1. item", "```", "[^2]: other", "---", "| a |"])(
        "ends at a line opening a block: %s",
        (line) => expect(textOf(`[^1]: one\n${line}\n`)).toBe("one")
    );
    it("is not one inside a code block", () => {
        expect(textOf("```\n[^1]: code\n```\n")).toBeUndefined();
    });
    it("keeps its offsets when line endings are mixed", () => {
        const raw = "A ==b==\r\nc\n\r\n[^1]: note\n";
        const { start, end } = parseFootnotes(raw).get("1");
        expect(raw.slice(start, end)).toBe("[^1]: note");
        const mixed = "x\r\ny\nz ==hi==\n";
        const h = first(mixed);
        expect(mixed.slice(h.start, h.end)).toBe("==hi==");
    });
});

describe("references", () => {
    const ids = (raw) => parseFootnoteRefs(raw).map((ref) => ref.id);
    it("counts one followed by a colon in a sentence, not the definition's own", () => {
        expect(ids("As said[^1]: more.\n\n[^1]: note[^2]\n")).toEqual(["1", "2"]);
    });
    it("ignores code", () => {
        expect(ids("`[^1]` b[^2]\n```\n[^3]\n```\n")).toEqual(["2"]);
    });
});

describe("annotating a highlight", () => {
    it("adds a footnote inside the highlight", () => {
        expect(annotate("A ==one== b.\n", "note")).toBe("A ==one[^1]== b.\n\n[^1]: note\n");
    });

    it("keeps every line of a long note in the footnote, and reads it back", () => {
        const text = "First.\n\nSecond paragraph.\n- a list";
        const raw = annotate("A ==one== b.\n", text);
        expect(raw).toBe("A ==one[^1]== b.\n\n[^1]: First.\n\n    Second paragraph.\n    - a list\n");
        expect(first(raw).annotation).toBe(text);
    });

    it("replaces the whole of a long note, leaving no line of the old one", () => {
        const raw = "A ==one[^1]== b.\n\n[^1]: old\nold too\n\n    and this\n\nLast.\n";
        expect(annotate(raw, "new")).toBe("A ==one[^1]== b.\n\n[^1]: new\n\nLast.\n");
    });

    it("clears the reference and the footnote together", () => {
        expect(annotate("A ==one[^1]== b.\n\n[^1]: note\n", "")).toBe("A ==one== b.\n");
        expect(annotate("A ==one[^1]== b.\n\n[^1]: note\nmore\n\nLast.\n", "")).toBe("A ==one== b.\n\nLast.\n");
        expect(annotate("A ==one==[^1] b.\n\n[^1]: note\n", "")).toBe("A ==one== b.\n");
    });

    it("keeps a footnote something else refers to", () => {
        const raw = "A ==one[^1]== b[^1].\n\n[^1]: note\n";
        expect(annotate(raw, "")).toBe("A ==one== b[^1].\n\n[^1]: note\n");
    });

    it("keeps CRLF line endings", () => {
        const raw = annotate("A ==one== b.\r\n", "x\ny");
        expect(raw).toBe("A ==one[^1]== b.\r\n\r\n[^1]: x\r\n    y\r\n");
        expect(annotate(raw, "")).toBe("A ==one== b.\r\n");
    });

    it("adding and clearing gives the note back", () => {
        const raw = "A ==one== b.\n\n> quote\n\n[^7]: other\n";
        expect(annotate(annotate(raw, "x\n\ny"), "")).toBe(raw);
    });

    it("knows each footnote of a highlight, and edits the one asked for", () => {
        const raw = "A ==one[^1] two[^2]==[^3] b[^4].\n\n[^1]: a\n[^2]: b\n[^3]: c\n[^4]: d\n";
        expect(first(raw).footnoteRefs.map((ref) => ref.id)).toEqual(["1", "2", "3"]);
        expect(annotate(raw, "B", "2")).toBe(raw.replace("[^2]: b", "[^2]: B"));
    });

    it("shows its text without footnote numbers", () => {
        expect(first("==one[^1] two[^n]==\n").text).toBe("one two");
    });
});

describe("removing a footnote", () => {
    it("leaves the blank line the next definition needs", () => {
        // Against a paragraph `[^2]:` is no longer a definition.
        const raw = "A[^1] B[^2].\n\n[^1]: one\n[^2]: two\n";
        expect(removeFootnoteFromRaw(raw, "1").raw).toBe("A B[^2].\n\n[^2]: two\n");
    });
    it("removes a reference followed by a colon", () => {
        expect(removeFootnoteFromRaw("As said[^1]: more.\n\n[^1]: note\n", "1").raw).toBe("As said: more.\n");
    });
    it("removes all the lines of the footnote", () => {
        expect(updateFootnoteInRaw("A[^1].\n\n[^1]: one\n\n    two\n\nEnd.\n", "1", " ")).toBe("A.\n\nEnd.\n");
    });
});

describe("annotating a selection", () => {
    it("numbers the footnote after the highest one", () => {
        expect(addFootnoteToRaw("A[^4] b.\n\n[^4]: x\n", 6, "y\nz")).toBe(
            "A[^4] [^5]b.\n\n[^4]: x\n\n[^5]: y\n    z\n"
        );
    });
    it("finds the annotation of a highlight selected whole, and only then", () => {
        const raw = "A ==🟡**one** two[^1]== b.\n\n[^1]: note\n";
        const at = (text) => [raw.indexOf(text), raw.indexOf(text) + text.length];
        expect(annotatedHighlightAt(raw, ...at("one** two"))?.annotation).toBe("note");
        expect(annotatedHighlightAt(raw, ...at("==🟡**one** two[^1]=="))?.annotation).toBe("note");
        expect(annotatedHighlightAt(raw, ...at("two"))).toBeNull();
        expect(annotatedHighlightAt(raw, ...at("A ==🟡**one** two[^1]== b"))).toBeNull();
        expect(annotatedHighlightAt("A ==one== b.", 4, 7)).toBeNull();
    });
});

describe("finding a highlight again after the note changed", () => {
    it("follows its text, to the nearest of those alike", () => {
        const known = parseHighlights("a\n==x==\n").highlights[0];
        const moved = parseHighlights("==y==\n==z==\n\n==x==\n\n\n\n\n==x==\n");
        expect(locateHighlight(moved, known).line).toBe(3);
        expect(locateHighlight(parseHighlights("==gone==\n"), known)).toBeNull();
    });
    it("tells repeats on one line apart when the line moved", () => {
        const known = parseHighlights("==x== ==x==\n").highlights[1];
        expect(locateHighlight(parseHighlights("new\n\n==x== ==x==\n"), known).id).toBe("2:1");
    });
});
