import type { MarkdownPostProcessorContext } from "obsidian";
import { stripHighlightMarkers } from "./colors";
import { parseFootnotes, parseHighlights, type Highlight } from "./highlights";

/**
 * The sections Reading view has rendered, with the context Obsidian gave for
 * each: it knows which note a section comes from and, at any later moment,
 * which of its lines.
 */
const sections = new WeakMap<Element, MarkdownPostProcessorContext>();

export function rememberSection(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
    sections.set(el, ctx);
}

export function sectionOf(from: Node): HTMLElement | null {
    const element = from.nodeType === 1 ? (from as Element) : from.parentElement;
    for (let node = element; node; node = node.parentElement) {
        if (sections.has(node)) return node as HTMLElement;
    }
    return null;
}

/** The note a rendered element comes from: an embedded one, or the note itself. */
export function sourcePathOf(element: Element): string | null {
    const section = sectionOf(element);
    return section ? (sections.get(section)?.sourcePath ?? null) : null;
}

export interface SectionSource {
    path: string;
    /** First and last line, or null when Obsidian does not say. */
    lines: { start: number; end: number } | null;
}

/** The note a section comes from, and its lines there. */
export function sectionSource(section: HTMLElement): SectionSource | null {
    const context = sections.get(section);
    if (!context) return null;
    const info = context.getSectionInfo(section);
    return { path: context.sourcePath, lines: info ? { start: info.lineStart, end: info.lineEnd } : null };
}

/** Source text as it reads once rendered: no link targets, no formatting. */
export function stripMarkdown(text: string): string {
    if (!text) return "";
    return text
        .replace(/\[\[(?:(?:[^\]|]|\](?!\]))+\|)?((?:[^\]]|\](?!\]))+)\]\]/g, "$1") // [[Link]] or [[Link|Alias]] -> Link/Alias
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // [Link](URL) -> Link
        .replace(/[*_~`]+/g, ""); // Bold, Italics, Strikethrough, Code
}

/** Letters and digits only, which rendering leaves as they are in the source. */
function comparable(text: string): string {
    return text.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "");
}

function comparableMark(mark: Element): string {
    const copy = mark.cloneNode(true) as Element;
    // The number of a footnote is not part of the highlighted text.
    copy.querySelectorAll("sup.footnote-ref, .footnote-backref").forEach((el) => el.remove());
    return comparable(copy.textContent ?? "");
}

function comparableSource(highlight: Highlight): string {
    const text = stripHighlightMarkers(highlight.text).replace(/<[^>]+>/g, "");
    return comparable(stripMarkdown(text));
}

/**
 * Which highlight of `raw` a rendered `<mark>` shows, or null when there is no
 * telling. The same words can be highlighted many times, so the mark is looked
 * up among the highlights of its own section and by its place among them.
 */
export function highlightOfMark(mark: HTMLElement, raw: string): Highlight | null {
    const { highlights } = parseHighlights(raw);
    const key = comparableMark(mark);
    const section = sectionOf(mark);
    const info = section ? sections.get(section)?.getSectionInfo(section) : null;

    if (section && info) {
        const inSection = highlights.filter((h) => h.line >= info.lineStart && h.line <= info.lineEnd);
        // An embedded note's marks belong to sections of their own.
        const marks = Array.from(section.querySelectorAll<HTMLElement>("mark")).filter((m) => sectionOf(m) === section);
        const same = inSection.filter((h) => comparableSource(h) === key);
        const sameMarks = marks.filter((m) => comparableMark(m) === key);
        if (key && same.length && same.length === sameMarks.length) return same[sameMarks.indexOf(mark)] ?? null;
        if (marks.length === inSection.length) return inSection[marks.indexOf(mark)] ?? null;
        return same.length === 1 ? same[0] : null;
    }

    // The footnotes at the end of the note have no lines of their own, and a
    // section rendered before the plugin was enabled is not known here.
    let candidates = highlights;
    if (mark.closest(".footnotes")) {
        const definitions = [...parseFootnotes(raw).values()];
        candidates = highlights.filter((h) => definitions.some((d) => h.start >= d.start && h.end <= d.end));
    }
    const same = candidates.filter((h) => key && comparableSource(h) === key);
    return same.length === 1 ? same[0] : null;
}

/** The rendered mark in `root` that shows `highlight`, if it is drawn. */
export function markOfHighlight(root: HTMLElement, highlight: Highlight, raw: string): HTMLElement | null {
    const key = comparableSource(highlight);
    return (
        Array.from(root.querySelectorAll<HTMLElement>("mark")).find(
            (mark) => comparableMark(mark) === key && highlightOfMark(mark, raw)?.id === highlight.id
        ) ?? null
    );
}
