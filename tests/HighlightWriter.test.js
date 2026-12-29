// What a highlight is written on, once it is known what was selected. The
// expected results are those Obsidian 1.16 renders with only the selected text
// highlighted and everything else unchanged.
import { describe, it, expect } from "vitest";
import { highlightable, referencePosition, removeHighlights, writeHighlights } from "../src/utils/highlightWriter";
import { addFootnoteToRaw, parseHighlights, removeHighlightAndExtrasFromRaw } from "../src/utils/highlights";
import { readNote } from "../src/utils/visibleSource";

/** The stretch of `raw` from the first `from` to the end of the `to` after it. */
function span(raw, from, to = from) {
    const start = raw.indexOf(from);
    const at = raw.indexOf(to, start);
    if (start < 0 || at < 0) throw new Error(`not in the note: ${from} … ${to}`);
    return { start, end: at + to.length };
}
const plain = { marker: (merged) => (merged ? `==(${merged})` : "=="), tags: "" };
const write = (raw, ...spans) => writeHighlights(raw, spans, plain);

describe("inline footnotes", () => {
    const raw = "En ==línea^[nota *en línea* aquí] y sigue.== Fin.";
    it("splits a highlight around one that is highlighted inside", () => {
        expect(write(raw, span(raw, "nota"))).toBe("En ==línea==^[==nota== *en línea* aquí] ==y sigue.== Fin.");
    });
});

describe("only what shows and was selected", () => {
    it("leaves out footnotes defined between two paragraphs", () => {
        const raw = "Uno[^1] dos.\n\n[^1]: Nota.\n\nTexto después.\n";
        expect(write(raw, span(raw, "dos", "Texto"))).toBe("Uno[^1] ==dos.==\n\n[^1]: Nota.\n\n==Texto== después.\n");
    });
    it("writes on a footnote when it is the one selected", () => {
        const raw = "Uno[^1] dos.\n\n[^1]: Nota larga.\n\n    Otro párrafo.\n";
        expect(write(raw, span(raw, "Nota", "Otro"))).toBe(
            "Uno[^1] dos.\n\n[^1]: ==Nota larga.==\n\n    ==Otro== párrafo.\n"
        );
    });
    it("leaves out code, comments, rules, math and embeds in between", () => {
        const raw = "Uno.\n\n```js\na;\n```\n\n%%\nx\n%%\n\n***\n\n$$\nx\n$$\n\n![[Otra]]\n\n    cod\n\nDos.\n";
        expect(write(raw, span(raw, "Uno", "Dos."))).toBe(raw.replace("Uno.", "==Uno.==").replace("Dos.", "==Dos.=="));
    });
    it("leaves out HTML blocks, link definitions and properties", () => {
        const raw = "---\na: b\n---\nUno [x][r].\n\n[r]: https://a.org\n\n<div>b</div>\n\n<br>\nc\n\nDos.\n";
        expect(write(raw, { start: 0, end: raw.length })).toBe(
            raw.replace("Uno [x][r].", "==Uno [x][r].==").replace("Dos.", "==Dos.==")
        );
    });
    it("writes each cell of a table, with outer pipes or without, in a callout too", () => {
        const bare = "a | b\n--- | ---\nc `x \\| y` | d\n\ne\n";
        expect(write(bare, span(bare, "b", "e"))).toBe("a | ==b==\n--- | ---\n==c `x \\| y`== | ==d==\n\n==e==\n");
        const quoted = "> [!note] T\n> | a | b |\n> |---|---|\n> | c | d |\n";
        expect(write(quoted, span(quoted, "T", "c"))).toBe(
            "> [!note] ==T==\n> | ==a== | ==b== |\n> |---|---|\n> | ==c== | d |\n"
        );
    });
    it("keeps marks at the start and the end of a line out", () => {
        const raw = "## Uno ##\n\n- [-] dos\n\n> tres\\\n> cuatro ^id\n\nCinco\n===\n";
        expect(write(raw, { start: 0, end: raw.length })).toBe(
            "## ==Uno== ##\n\n- [-] ==dos==\n\n> ==tres==\\\n> ==cuatro== ^id\n\n==Cinco==\n===\n"
        );
    });
    it("says when there is nothing to write on", () => {
        const raw = "```\ncod\n```\n\n![[Otra]]\n\nx\n";
        expect(write(raw, span(raw, "cod"))).toBe(null);
        expect(write(raw, span(raw, "![[Otra]]"))).toBe(null);
        expect(highlightable(raw, [span(raw, "cod")])).toBe(null);
        expect(highlightable(raw, [span(raw, "cod", "x")])).toEqual(span(raw, "x"));
    });
});

describe("markup around the selection", () => {
    const cases = [
        [
            "an address that holds ==",
            "a [b](https://a.org/?q==c) d",
            "a",
            "d",
            "==a== [==b==](https://a.org/?q==c) ==d==",
        ],
        ["code that would close it", "a `b==c` d", "a", "d", "==a== `b==c` ==d=="],
        ["code with a comparison", "a `b == c` d", "a", "d", "==a `b == c` d=="],
        ["half an HTML element", "a <u>b c</u> d", "a", "b", "==a== <u>==b== c</u> d"],
        [
            "a reference link",
            "a [b c][r] d\n\n[r]: https://a.org",
            "a",
            "b",
            "==a== [==b== c][r] d\n\n[r]: https://a.org",
        ],
        [
            "a link whose name is its text",
            "a [r] d\n\n[r]: https://a.org",
            "r",
            "r",
            "a ==[r]== d\n\n[r]: https://a.org",
        ],
        ["stars with spaces around", "2 * 3 * 4", "3", "4", "2 * ==3== * ==4=="],
        ["a stray == inside", "a ==b == c d", "a", "d", "==a ==b == c d=="],
        ["a stray == at the edge", "un joven== poeta", "joven==", "joven==", "un ==joven&#61;&#61;== poeta"],
        ["an escaped ==", "a \\==b c", "a", "b", "==a \\=\\=b== c"],
        ["a word with underscores in it", "un snake_case_name b", "name", "name", "un snake\\_case\\_==name== b"],
        ["an image that is a link", "[![x](i.png)](u) a b", "a", "a", "[![x](i.png)](u) ==a== b"],
    ];
    it.each(cases)("%s", (_, raw, from, to, expected) => {
        expect(write(raw, span(raw, from, to))).toBe(expected);
    });
});

describe("highlights already there", () => {
    it("takes in the ones it touches, colour and all", () => {
        const raw = "**==🟢uno==** dos ==tres== cuatro";
        expect(write(raw, span(raw, "uno", "dos"))).toBe("**==(green)uno==** ==(green)dos== ==tres== cuatro");
        expect(write("a ==b== c", { start: 0, end: 5 })).toBe("==a b== c");
    });
    it("takes in one that runs over two lines", () => {
        expect(write("a ==b\nc== d", { start: 10, end: 11 })).toBe("a ==b\nc== ==d==");
        expect(write("a ==🔴b\nc== d", { start: 8, end: 13 })).toBe("a ==(red)b==\n==(red)c d==");
    });
    it("removes the ones it touches and no other", () => {
        const raw = "==uno== dos ==🔴tres==\n\n==cuatro\ncinco==";
        expect(removeHighlights(raw, [span(raw, "tres")])).toBe("==uno== dos tres\n\n==cuatro\ncinco==");
        expect(removeHighlights(raw, [span(raw, "cinco")])).toBe("==uno== dos ==🔴tres==\n\ncuatro\ncinco");
        expect(removeHighlights(raw, [span(raw, "dos")])).toBe(null);
    });
});

describe("tags", () => {
    it.each([
        ["a palabra b", "labra", "a #t pa==labra== b"],
        ["a (uno) b", "uno", "a #t (==uno==) b"],
        ["a **uno dos** b", "uno", "a **#t ==uno== dos** b"],
        ["a [uno dos](u) b", "dos", "a #t [uno ==dos==](u) b"],
        ["- a", "a", "- #t ==a=="],
    ])("go where Obsidian reads one: %s", (raw, text, expected) => {
        expect(writeHighlights(raw, [span(raw, text)], { ...plain, tags: "#t " })).toBe(expected);
    });
});

describe("bare addresses", () => {
    it.each([
        ["Ver www.a.org/x. Fin", "a.org", "Ver ==www.a.org/x==. Fin"],
        ["Ver https://a.org/x(y)z, fin", "(y)", "Ver ==https://a.org/x(y)z==, fin"],
        ["(https://a.org/x), dos tres", "), dos", "(https://a.org/x), ==dos== tres"],
        ["Ver **https://a.org/x_y**[^1] y _z_", "y _z_", "Ver **https://a.org/x_y**[^1] ==y _z_=="],
        ["[ver https://a.org/x aquí] y", "org", "[ver https://a.==org==/x aquí] y"],
        ["| a | ==https://a.org/x== |\n| --- | --- |", "org/x", "| a | ==https://a.org/x== |\n| --- | --- |"],
        ["[a](https://a.org/x)b www.c.org d", "b", "[a](https://a.org/x)==b== www.c.org d"],
    ])("%s", (raw, text, expected) => {
        const start = text === "b" ? raw.indexOf(")b") + 1 : raw.lastIndexOf(text);
        expect(writeHighlights(raw, [{ start, end: start + text.length }], plain)).toBe(expected);
    });
});

describe("the reference of an annotation", () => {
    it.each([
        ["Uno dos tres", "dos", "Uno dos@ tres"],
        ["Uno **dos** tres", "dos", "Uno **dos@** tres"],
        ["Ver [uno dos](https://a.org) tres", "uno", "Ver [uno dos](https://a.org)@ tres"],
        ["Ver [[Nota|uno dos]] tres", "uno", "Ver [[Nota|uno dos]]@ tres"],
        ["Ver `uno dos` tres", "uno", "Ver `uno dos`@ tres"],
        ["Ver^[uno dos] tres", "uno", "Ver^[uno dos]@ tres"],
        ["Ver https://a.org/x, tres", "org", "Ver https://a.org/x,@ tres"],
        ["| a [b c](u) | d |\n| --- | --- |\n| e | f |", "b", "| a [b c](u)@ | d |\n| --- | --- |\n| e | f |"],
    ])("goes after what cannot hold it: %s", (raw, text, expected) => {
        const at = referencePosition(raw, span(raw, text).end);
        expect(raw.slice(0, at) + "@" + raw.slice(at)).toBe(expected);
    });
});

describe("a reference written after an address or square brackets", () => {
    it.each([
        ["Ver https://a.org/x aquí", "org/x", "Ver https://a.org/x [^1] aquí"],
        ["Esto [sic] es", "[sic]", "Esto [sic] [^1] es"],
        ["Ver [uno](https://a.org) es", ".org)", "Ver [uno](https://a.org)[^1] es"],
    ])("stands apart where it would not work: %s", (raw, text, expected) => {
        const at = span(raw, text).end;
        expect(addFootnoteToRaw(raw, at, "n")).toBe(`${expected}\n\n[^1]: n\n`);
    });
});

describe("links and images", () => {
    it.each([
        ["- [\n\tMás de esto\n\t](https://a.org/x_y)", "Más", "esto", "- [\n\t==Más de esto==\n\t](https://a.org/x_y)"],
        ["[uno\ndos](https://a.org) tres", "uno", "tres", "[==uno==\n==dos==](https://a.org) ==tres=="],
        [
            "- [\n\tMás de esto\n\t](https://a.org/x_y)\n- # Fin",
            "de",
            "Fin",
            "- [\n\tMás ==de esto==\n\t](https://a.org/x_y)\n- # ==Fin==",
        ],
        [
            "> Con [uno\n> dos](https://a.org) tres",
            "Con",
            "tres",
            "> ==Con== [==uno==\n> ==dos==](https://a.org) ==tres==",
        ],
        ["a <u>b\nc</u> d", "a", "d", "==a== <u>==b==\n==c==</u> ==d=="],
        ["Uno ![a](https://a.org/m_(2)_x.jpg) dos", "Uno", "dos", "==Uno ![a](https://a.org/m_(2)_x.jpg) dos=="],
        ["[uno](a b) dos", "uno", "uno", "[==uno==](a b) dos"],
        ['[uno](a "b c") dos', "uno", "dos", '==[uno](a "b c") dos=='],
    ])("%s", (raw, from, to, expected) => {
        expect(write(raw, span(raw, from, to))).toBe(expected);
    });
});

describe("one mark after another at the start of a line", () => {
    it.each([
        ["a[^1]\n\n[^1]: 15. The Dutch", "The Dutch", "a[^1]\n\n[^1]: 15. ==The Dutch=="],
        ["- # Uno", "Uno", "- # ==Uno=="],
        ["- > Uno", "Uno", "- > ==Uno=="],
        ["1. - [x] Uno", "Uno", "1. - [x] ==Uno=="],
        ["# 1. Uno", "1. Uno", "# ==1. Uno=="],
    ])("%s", (raw, text, expected) => {
        expect(write(raw, span(raw, text))).toBe(expected);
        // A selection that starts in the text leaves the footnotes alone.
        const all = write(raw, { start: 0, end: raw.length });
        expect(all.includes(`==${text}==`)).toBe(!raw.includes("[^1]:"));
    });
});

describe("four asterisks in a row", () => {
    const raw = "**Uno** **y dos****.**";
    it("keep the bold text bold", () => {
        expect(referencePosition(raw, raw.indexOf("dos") + 5)).toBe(raw.indexOf("."));
        expect(referencePosition(raw, raw.indexOf("dos") + 3)).toBe(raw.indexOf("dos") + 3);
        expect(write(raw, span(raw, "dos", ".**"))).toBe("**Uno** **y ==dos\\*\\*==**.**");
    });
});

describe("part of a tag takes it whole", () => {
    it.each([
        ["Ver #uno/dos#tres/cuatro aquí", "tro", "Ver #uno/dos==#tres/cuatro== aquí"],
        ["Ver **#cuatro** aquí", "tro", "Ver ==**#cuatro**== aquí"],
        ["Ver `a`#cuatro aquí", "tro", "Ver `a`==#cuatro== aquí"],
        ["Ver [a](b)#cuatro aquí", "tro", "Ver [a](b)==#cuatro== aquí"],
        ["Ver (#cuatro) aquí", "tro", "Ver (#cua==tro==) aquí"],
        ["Ver C#cuatro aquí", "tro", "Ver C#cua==tro== aquí"],
    ])("%s", (raw, text, expected) => {
        expect(write(raw, span(raw, text))).toBe(expected);
    });
});

describe("a link that runs over two lines", () => {
    const tagged = (raw, ...spans) => writeHighlights(raw, spans, { marker: () => "==", tags: "#t " });
    const raw = "Con [uno\ndos](https://a.org) tres";
    it("is not broken by a tag", () => {
        expect(tagged(raw, span(raw, "uno"))).toBe("Con #t [==uno==\ndos](https://a.org) tres");
        expect(tagged(raw, span(raw, "dos"))).toBe("Con #t [uno\n==dos==](https://a.org) tres");
        expect(tagged(raw, span(raw, "Con", "dos"))).toBe("#t ==Con== [==uno==\n==dos==](https://a.org) tres");
        expect(tagged(raw, span(raw, "tres"))).toBe("Con [uno\ndos](https://a.org) #t ==tres==");
        const item = "- [\n\tMás de esto\n\t](https://a.org/x_y)";
        expect(tagged(item, span(item, "de"))).toBe("- #t [\n\tMás ==de== esto\n\t](https://a.org/x_y)");
    });
    it("is not broken by the reference of an annotation", () => {
        const after = raw.indexOf(" tres");
        expect(referencePosition(raw, raw.indexOf("uno") + 3)).toBe(after);
        expect(referencePosition(raw, raw.indexOf("dos") + 3)).toBe(after);
        expect(referencePosition(raw, 3)).toBe(3);
    });
});

describe("removing", () => {
    it("leaves a highlight in an inline footnote when only its number was selected", () => {
        const raw = "Una ==dos==^[nota ==tres==] fin.";
        expect(removeHighlights(raw, [span(raw, "Una", "fin")])).toBe("Una dos^[nota ==tres==] fin.");
        expect(removeHighlights(raw, [span(raw, "tres")])).toBe("Una ==dos==^[nota tres] fin.");
    });
});

describe("the order of footnotes", () => {
    it("is that of their references, and those in a footnote come last", () => {
        const raw = "a[^b] b^[en línea] c[^a] d[^b]\n\n[^a]: A [^c]\n[^b]: B\n[^c]: C\n[^d]: nadie\n";
        const texts = readNote(raw).footnotes.map((f) => raw.slice(f.start, f.end));
        expect(texts).toEqual(["[^b]: B", "en línea", "[^a]: A [^c]", "[^c]: C"]);
    });
});

describe("removing a highlight with its tags and annotation", () => {
    const all = (raw, index = 0) => removeHighlightAndExtrasFromRaw(raw, parseHighlights(raw).highlights[index]);
    it.each([
        ["Uno #a #b ==🟢dos[^1]== tres.\n\n[^1]: Nota.\n", "Uno dos tres.\n"],
        ["- #a ==dos== tres", "- dos tres"],
        ["Uno ==dos==[^1] tres.\n\n[^1]: Nota.\n    Sigue.\n", "Uno dos tres.\n"],
        // A citation in the passage is not the annotation.
        ["Uno ==dos[^1] y[^2]==.\n\n[^1]: Cita.\n[^2]: Nota.\n", "Uno dos[^1] y.\n\n[^1]: Cita.\n"],
        // Nor does a footnote go that the note uses elsewhere.
        ["Uno ==dos[^1]== y tres[^1].\n\n[^1]: Nota.\n", "Uno dos y tres[^1].\n\n[^1]: Nota.\n"],
        ["Uno ==dos== tres", "Uno dos tres"],
    ])("%s", (raw, expected) => {
        expect(all(raw)).toBe(expected);
    });
    it("leaves the other highlights as they are", () => {
        const raw = "#a ==uno[^1]== #a ==uno[^2]==\n\n[^1]: A.\n[^2]: B.\n";
        expect(all(raw, 1)).toBe("#a ==uno[^1]== uno\n\n[^1]: A.\n");
    });
});
