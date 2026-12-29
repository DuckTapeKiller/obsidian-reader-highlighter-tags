// The highlight covers the characters selected: no more, no less, and never a
// guess. Rendered as Obsidian 1.16 renders, where a footnote reference is a
// bare number, with the lines each section comes from.
import { describe, it, expect, vi } from "vitest";
import { setup, textNodes, highlightRange } from "./WritePath.test.js";
import { TFile } from "./obsidian-stub.js";
import { rememberSection } from "../src/utils/renderedHighlights";
import { align, readNote, visibleCharacters } from "../src/utils/visibleSource";
import { withMarkup } from "../src/utils/inlineMarkdown";

const ref = (n) =>
    `<sup class="footnote-ref" data-footnote-id="fnref-${n}"><a class="footnote-link" href="#fn-${n}">${n}</a></sup>`;

/** `sections` are the rendered sections, each with its first and last line. */
async function note(raw, sections, known = true) {
    const ctx = await setup(raw, sections.map(([html]) => `<div>${html}</div>`).join(""));
    ctx.plugin.app.vault.getAbstractFileByPath = (path) => (path === "note.md" ? new TFile("note.md") : null);
    ctx.plugin.handleSelectionFailure = vi.fn();
    if (known) {
        [...ctx.content.children].forEach((el, i) => {
            const [, lineStart, lineEnd] = sections[i];
            rememberSection(el, {
                sourcePath: "note.md",
                getSectionInfo: () => (lineStart === undefined ? null : { text: raw, lineStart, lineEnd }),
            });
        });
    }
    ctx.select = async (from, to, last = false) => {
        const nodes = textNodes(ctx.content);
        const a = nodes.find((n) => n.nodeValue.includes(from));
        const ends = nodes.filter((n) => n.nodeValue.includes(to));
        const b = last ? ends[ends.length - 1] : ends[0];
        await highlightRange(ctx, a, a.nodeValue.indexOf(from), b, b.nodeValue.indexOf(to) + to.length);
        return ctx.out();
    };
    return ctx;
}

const first =
    "En la antigua Roma, un **catamito** (del [latín](https://es.wikipedia.org/wiki/Lat%C3%ADn)) era el compañero de un hombre mayor.[^1] Era un término de afecto, pero también un insulto.[^2]";
const second = "La palabra deriva de la forma latina. Más adelante se usó en la antigua Grecia.[^3]";
const article = `${first}\n\n${second}\n\n[^1]: Uno.\n[^2]: Dos.\n[^3]: Tres.\n`;
const rendered = [
    [
        `<p>En la antigua Roma, un <strong>catamito</strong> (del <a class="external-link">latín</a>) era el compañero de un hombre mayor.${ref(1)} Era un término de afecto, pero también un insulto.${ref(2)}</p>`,
        0,
        0,
    ],
    [`<p>La palabra deriva de la forma latina. Más adelante se usó en la antigua Grecia.${ref(3)}</p>`, 2, 2],
];

describe("a paragraph with footnotes, selected whole", () => {
    for (const known of [true, false]) {
        it(`is highlighted whole and nothing after it (lines ${known ? "" : "not "}known)`, async () => {
            const ctx = await note(article, rendered, known);
            const p = ctx.content.querySelector("p");
            const nodes = textNodes(p);
            await highlightRange(ctx, nodes[0], 0, nodes[nodes.length - 1], 1);
            const lines = ctx.out().split("\n");
            expect(lines[0].replace("==[^2]", "[^2]==")).toBe(`==${first}==`);
            expect(lines[2]).toBe(second);
        });
    }
    it("leaves out the footnote's number when that was not selected", async () => {
        const ctx = await note(article, rendered);
        expect((await ctx.select("término", "insulto.")).split("\n")[0]).toContain(
            "Era un ==término de afecto, pero también un insulto.==[^2]"
        );
    });
});

describe("exactly what was selected", () => {
    it("takes the second of two equal phrases", async () => {
        const ctx = await note(article, rendered);
        const out = await ctx.select("antigua Grecia", "antigua Grecia");
        expect(out).toContain("se usó en la ==antigua Grecia==.[^3]");
        expect(out).toContain("En la antigua Roma");
    });
    it("does not take in a comma, a full stop or a bracket next to it", async () => {
        const raw = "Uno (dos), tres «cuatro».";
        for (const word of ["dos", "tres", "cuatro"]) {
            const ctx = await note(raw, [[`<p>${raw}</p>`, 0, 0]]);
            expect(await ctx.select(word, word)).toBe(raw.replace(word, `==${word}==`));
        }
    });
    it("starts and ends inside words, across paragraphs", async () => {
        const ctx = await note(article, rendered);
        const lines = (await ctx.select("sulto.", "La pal")).split("\n");
        expect(lines[0]).toMatch(/un in==sulto\.\[\^2\]==$/);
        expect(lines[2]).toBe(second.replace("La pal", "==La pal=="));
    });
    it("reads a link whose address has brackets, and a table cell in part", async () => {
        const raw =
            "Ver [Mercurio](https://a.org/wiki/Mercury_(planet)) hoy.\n\n| A | B |\n| --- | --- |\n| uno dos | tres |";
        const ctx = await note(raw, [
            [`<p>Ver <a>Mercurio</a> hoy.</p>`, 0, 0],
            [`<table><tr><th>A</th><th>B</th></tr><tr><td>uno dos</td><td>tres</td></tr></table>`, 2, 4],
        ]);
        await ctx.select("Mercurio", "Mercurio");
        expect(await ctx.select("dos", "dos")).toBe(
            raw.replace("[Mercurio](https://a.org/wiki/Mercury_(planet))", "==$&==").replace("uno dos", "uno ==dos==")
        );
    });
    it("tells footnotes that read alike apart by their order", async () => {
        const raw = "Uno[^a] y dos[^b].\n\n[^b]: Ibid.\n[^a]: Ibid.\n";
        const li = `<li>Ibid.<a class="footnote-backref">↩︎</a></li>`;
        const ctx = await note(raw, [
            [`<p>Uno${ref(1)} y dos${ref(2)}.</p>`, 0, 0],
            [`<section class="footnotes"><ol>${li}${li}</ol></section>`],
        ]);
        const nodes = textNodes(ctx.content).filter((n) => n.nodeValue === "Ibid.");
        await highlightRange(ctx, nodes[1], 0, nodes[1], 5);
        expect(ctx.out()).toBe(raw.replace("[^b]: Ibid.", "[^b]: ==Ibid.=="));
    });
});

describe("what is folded away", () => {
    it("is left alone under a heading and in a callout", async () => {
        const raw = "Uno.\n\n## Dos\n\nOculto.\n\n## Tres\n\n> [!note]- Cuatro\n> oculto\n\nCinco.";
        const ctx = await note(raw, [
            ["<p>Uno.</p>", 0, 0],
            [`<h2>Dos</h2>`, 2, 2],
            [`<h2>Tres</h2>`, 6, 6],
            [
                `<div class="callout is-collapsible is-collapsed"><div class="callout-title"><div class="callout-title-inner">Cuatro</div></div><div class="callout-content"><p>oculto</p></div></div>`,
                8,
                9,
            ],
            ["<p>Cinco.</p>", 11, 11],
        ]);
        ctx.content.children[1].classList.add("is-collapsed");
        expect(await ctx.select("Uno", "Cinco.")).toBe(
            "==Uno.==\n\n## ==Dos==\n\nOculto.\n\n## ==Tres==\n\n> [!note]- ==Cuatro==\n> oculto\n\n==Cinco.=="
        );
    });
});

describe("an embedded note", () => {
    it("does not cut short a selection that runs across it", async () => {
        const raw = "Uno ![[Otra]] dos.\n\nTres.";
        const embed = `<span class="internal-embed"><div class="metadata-container is-collapsed">Propiedades</div><h2>Parte</h2></span>`;
        const ctx = await note(raw, [
            [`<p>Uno ${embed} dos.</p>`, 0, 0],
            ["<p>Tres.</p>", 2, 2],
        ]);
        expect(await ctx.select("dos", "Tres.")).toBe("Uno ![[Otra]] ==dos.==\n\n==Tres.==");
    });
});

describe("two footnotes in a row", () => {
    it("are both read as footnotes", () => {
        const raw = "Uno[^1][^2] dos[^3].\n\n[^1]: A.\n[^2]: B.\n[^3]: C.";
        expect(readNote(raw).footnotes.length).toBe(3);
    });
    it("are not when they stand straight after square brackets", () => {
        const text = visibleCharacters("Uno [sic][^1][^2]", 0, 17);
        expect(text.map((c) => c.char).join("")).toMatch(/^Uno\[sic\]\[\^1\].$/u);
    });
});

describe("a selection that is not in the note", () => {
    it("asks instead of highlighting something like it", async () => {
        const raw = "Los barcos salieron del puerto al amanecer con todas las velas desplegadas.";
        const ctx = await note(raw, [["<p>Los barcos salieron del muelle al amanecer con todas las velas.</p>"]]);
        await ctx.select("Los barcos", "velas.");
        expect(ctx.out()).toBe(raw);
        expect(ctx.plugin.handleSelectionFailure).toHaveBeenCalledOnce();
    });
});

describe("the text a note shows", () => {
    const shown = (raw) =>
        visibleCharacters(raw, 0, raw.length)
            .map((c) => c.char)
            .join("");
    it("has no addresses, prefixes or markers, and one character for a formula or a note", () => {
        expect(shown('> - [x] a [b](c "d (e)") ==🟡f== [[g|h]] [[i#j]]')).toBe("abfhi>j");
        expect(shown("x[^1] $a^2$ ![[y.png]] `a*b` \\*z &amp; <br>k")).toBe("x\ue002\ue000\ue001a*b*z&k");
    });
    it("lines up with the rendered text, passing over what only the source has", () => {
        expect([...align([..."uno dos"], [..."**uno** dos"])]).toEqual([2, 3, 4, 7, 8, 9, 10]);
        expect(align([], [])).toHaveLength(0);
    });
    it("takes markup in only with its partner", () => {
        expect(withMarkup("a **b** c", 4, 5)).toEqual([2, 7]);
        expect(withMarkup("Hold*.* A", 0, 4)).toEqual([0, 4]);
    });
});

describe("a stray marker inside a highlight", () => {
    it("is escaped so that it cannot close it", async () => {
        const raw = "Fue el modelo del joven== poeta maldito.";
        const ctx = await note(raw, [[`<p>${raw}</p>`, 0, 0]]);
        expect(await ctx.select("Fue", "maldito.")).toBe("==Fue el modelo del joven\\=\\= poeta maldito.==");
    });
});
