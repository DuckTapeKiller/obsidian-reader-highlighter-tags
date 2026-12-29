// Where in a note's source a selection made in Reading view begins and ends.
//
// Obsidian says which lines each rendered section comes from. The section's
// text is laid beside those lines (see visibleSource.ts), and the first and
// last selected characters are read off: the very characters selected, however
// often the same words appear and whatever markup lies between them.

import type { SourceSpan } from "./highlightWriter";
import { sectionOf, sectionSource } from "./renderedHighlights";
import { align, FOOTNOTE_MARK, isSeen, MATH_MARK, MEDIA_MARK, readNote, visibleCharacters } from "./visibleSource";
import type { NoteFootnote, VisibleCharacter } from "./visibleSource";

/** A rendered character, or an element standing for one, with where it is. */
interface RenderedCharacter {
    char: string;
    node: Node;
    offset: number;
}

/** Drawn by Obsidian or a theme, not text of the note. */
const NOT_NOTE_TEXT =
    "button, style, script, .footnote-backref, .copy-code-button, .code-block-flair, .frontmatter, .frontmatter-container, .callout-icon, .callout-fold, .list-bullet, .list-collapse-indicator, .heading-collapse-indicator, .collapse-indicator, .mod-header, .mod-footer";

/** What an element is read as when it stands for something other than its text. */
function markFor(element: Element): string | null {
    if (element.matches("sup.footnote-ref")) return FOOTNOTE_MARK;
    if (element.matches(".math")) return MATH_MARK;
    if (element.matches(".internal-embed, img, video, audio, iframe")) return MEDIA_MARK;
    return null;
}

function readRendered(root: Node): RenderedCharacter[] {
    const out: RenderedCharacter[] = [];
    const visit = (node: Node): void => {
        if (node.nodeType === 3) {
            const text = node.nodeValue ?? "";
            for (let k = 0; k < text.length; ) {
                const char = String.fromCodePoint(text.codePointAt(k) ?? 0);
                if (isSeen(char)) out.push({ char, node, offset: k });
                k += char.length;
            }
            return;
        }
        if (node.nodeType !== 1) return;
        if (node !== root) {
            const element = node as Element;
            if (element.matches(NOT_NOTE_TEXT)) return;
            const mark = markFor(element);
            if (mark) {
                out.push({ char: mark, node, offset: 0 });
                return;
            }
        }
        node.childNodes.forEach(visit);
    };
    visit(root);
    return out;
}

/** Whether `range` holds any of `character`: any of its text, for an element. */
function isSelected(range: Range, { char, node, offset }: RenderedCharacter): boolean {
    if (!range.intersectsNode(node)) return false;
    if (node.nodeType === 3) {
        if (node === range.startContainer && offset + char.length <= range.startOffset) return false;
        if (node === range.endContainer && offset >= range.endOffset) return false;
        return true;
    }
    const parent = node.parentNode;
    if (!parent) return false;
    const index = Array.from(parent.childNodes).indexOf(node as ChildNode);
    if (range.comparePoint(parent, index) === 0 && range.comparePoint(parent, index + 1) === 0) return true;
    const inside = range.cloneRange();
    if (range.comparePoint(parent, index) !== 0) inside.setStart(range.startContainer, range.startOffset);
    else inside.setStartBefore(node);
    if (range.comparePoint(parent, index + 1) === 0) inside.setEndAfter(node);
    return inside.toString().trim() !== "";
}

const isWord = (char: string) => /[\p{L}\p{N}]/u.test(char);

/** The letters and digits of `text`, all that two readings of it must share. */
const wordsOf = (characters: { char: string }[]) =>
    characters
        .map(({ char }) => char)
        .filter(isWord)
        .join("");

/** One stretch of rendered text, and where each of its characters comes from. */
class Alignment {
    private readonly map: Int32Array | null;

    constructor(
        private readonly rendered: RenderedCharacter[],
        private readonly source: VisibleCharacter[]
    ) {
        this.map = align(
            rendered.map((c) => c.char),
            source.map((c) => c.char)
        );
    }

    /**
     * Whether the character at `index` is certain: it and its neighbours, up to
     * a few on either side, sit together in the source too, with no word of the
     * source between them that is not rendered.
     */
    private certain(index: number): boolean {
        const map = this.map;
        if (!map || map[index] < 0) return false;
        const agree = (step: 1 | -1): number => {
            let count = 0;
            let at = map[index];
            for (let k = index + step; count < 8 && k >= 0 && k < this.rendered.length; k += step) {
                if (map[k] < 0) {
                    if (isWord(this.rendered[k].char)) break;
                    continue;
                }
                const between = step > 0 ? this.source.slice(at + 1, map[k]) : this.source.slice(map[k] + 1, at);
                if (wordsOf(between)) break;
                at = map[k];
                count++;
            }
            return count;
        };
        const before = agree(-1);
        const after = agree(1);
        return before + after >= Math.min(6, this.rendered.length - 1);
    }

    /**
     * The source range of the rendered characters `from` to `to`, or null when
     * the two texts do not read the same there. Characters at either end that
     * the note does not hold, such as a callout's default title, are passed
     * over.
     */
    locate(from: number, to: number): { start: number; end: number } | null {
        const map = this.map;
        if (!map) return null;
        let first = from;
        while (first <= to && map[first] < 0) first++;
        let last = to;
        while (last >= first && map[last] < 0) last--;
        if (first > last || !this.certain(first) || !this.certain(last)) return null;
        let words = 0;
        let found = 0;
        for (let k = from; k <= to; k++) {
            if (!isWord(this.rendered[k].char)) continue;
            words++;
            if (map[k] >= 0) found++;
        }
        if (found < words * 0.9) return null;
        return { start: this.source[map[first]].start, end: this.source[map[last]].end };
    }
}

/** The lines `from` to `to` of `raw`, as offsets. */
function lineRange(raw: string, from: number, to: number): { start: number; end: number } {
    let start = 0;
    for (let line = 0; line < from; line++) {
        const next = raw.indexOf("\n", start);
        if (next < 0) break;
        start = next + 1;
    }
    let end = start;
    for (let line = from; line <= to; line++) {
        const next = raw.indexOf("\n", end);
        if (next < 0) return { start, end: raw.length };
        end = next + 1;
    }
    return { start, end: Math.max(start, end - 1) };
}

/**
 * The footnote a rendered one shows. They stand in the order Obsidian numbers
 * them, so a row of "Ibid." is told apart by it.
 */
function footnoteShown(item: Element, raw: string): NoteFootnote | null {
    const words = (el: Element) => wordsOf(readRendered(el));
    const text = words(item);
    const list = item.closest(".footnotes");
    if (!list) return null;
    const items = Array.from(list.querySelectorAll("li")).filter((el) => footnoteOf(el) === el);
    const { footnotes } = readNote(raw);
    const at = footnotes[items.indexOf(item as HTMLLIElement)];
    if (at && (items.length === footnotes.length || wordsOf(at.characters) === text)) return at;
    const same = footnotes.filter((note) => text && wordsOf(note.characters) === text);
    const alike = items.filter((el) => words(el) === text);
    return same.length === alike.length ? (same[alike.indexOf(item as HTMLLIElement)] ?? null) : null;
}

/** The footnote, at the end of the note, that `node` is in. */
function footnoteOf(node: Node): Element | null {
    const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
    return element?.closest(".footnotes > ol > li") ?? null;
}

export interface SourceRange {
    path: string;
    raw: string;
    start: number;
    end: number;
    /**
     * The stretches selected: one of the text and one for each footnote, which
     * shows at the end of the note wherever it is written.
     */
    spans: SourceSpan[];
}

/**
 * The source of the selection `range`, or null when it cannot be told: the
 * section was rendered before the plugin loaded, or what it shows was not
 * written in the note. `read` gives the text of the note at a path.
 */
export async function locateRange(
    range: Range,
    read: (path: string) => Promise<string | null>
): Promise<SourceRange | null> {
    const common = range.commonAncestorContainer;
    const top = common.nodeType === 3 ? common.parentNode : common;
    if (!top) return null;
    const selected = readRendered(top).filter((c) => isSelected(range, c));

    // The selected characters of each section, and of each footnote.
    const groups: { unit: Element; section: HTMLElement; note: boolean; from: number; to: number }[] = [];
    selected.forEach((c, index) => {
        const section = sectionOf(c.node);
        if (!section) return;
        const note = footnoteOf(c.node);
        const unit = note ?? section;
        const group = groups[groups.length - 1];
        if (group?.unit === unit) group.to = index;
        else groups.push({ unit, section, note: note !== null, from: index, to: index });
    });
    if (!groups.length) return null;

    // A selection that runs into an embedded note keeps to the one it starts in.
    const path = sectionSource(groups[0].section)?.path;
    const raw = path === undefined ? null : await read(path);
    if (path === undefined || raw === null) return null;

    /** Where a group is in the source, null when it cannot be told, and "none" when none of it is text. */
    const locate = ({ unit, section, note, from, to }: (typeof groups)[number]): SourceSpan | "none" | null => {
        const info = sectionSource(section);
        if (!info || info.path !== path) return "none";
        let source: VisibleCharacter[] | undefined;
        if (note) source = footnoteShown(unit, raw)?.characters;
        else if (info.lines) {
            const lines = lineRange(raw, info.lines.start, info.lines.end);
            source = visibleCharacters(raw, lines.start, lines.end);
            // What a query or a diagram shows is not in the note.
            if (source.every((c) => c.fixed)) return "none";
        }
        if (!source) return null;
        const rendered = readRendered(unit);
        const indexOf = (c: RenderedCharacter) => rendered.findIndex((r) => r.node === c.node && r.offset === c.offset);
        const first = indexOf(selected[from]);
        const last = indexOf(selected[to]);
        // What an embed or an image shows in its place is not in the note.
        if (first < 0 || last < 0) return "none";
        return new Alignment(rendered, source).locate(first, last);
    };

    // Of the text only the two ends need finding; the sections between them
    // are selected whole.
    let spans: SourceSpan[] = [];
    const text = groups.filter((group) => !group.note);
    const end = (order: typeof text) => {
        for (const group of order) {
            const found = locate(group);
            if (found !== "none") return found;
        }
        return "none";
    };
    const head = end(text);
    const tail = text.length > 1 ? end([...text].reverse()) : head;
    if (!head || !tail) return null;
    if (head !== "none" && tail !== "none") {
        if (tail.end < head.start) return null;
        spans = without({ start: head.start, end: tail.end }, foldedSpans(top, range, path, raw));
    }
    for (const group of groups) {
        const found = group.note ? locate(group) : "none";
        if (!found) return null;
        if (found !== "none") spans.push(found);
    }
    const last = spans[spans.length - 1] ?? { start: 0, end: 0 };
    return { path, raw, start: (spans[0] ?? last).start, end: last.end, spans };
}

/** `span` in pieces, without the parts in `holes`. */
function without(span: SourceSpan, holes: SourceSpan[]): SourceSpan[] {
    return holes.reduce(
        (spans, hole) =>
            spans.flatMap(({ start, end }) =>
                hole.end <= start || hole.start >= end
                    ? [{ start, end }]
                    : [
                          { start, end: hole.start },
                          { start: hole.end, end },
                      ].filter((part) => part.start < part.end)
            ),
        [span]
    );
}

/**
 * What is folded away within `range`: under a heading, in a callout or in a
 * list item. It does not show, so it is not part of what was selected.
 */
function foldedSpans(top: Node, range: Range, path: string, raw: string): SourceSpan[] {
    const root = top.nodeType === 1 ? (top as Element) : top.parentElement;
    if (!root) return [];
    // Obsidian marks more than these as collapsed, such as an embedded note's
    // properties. Those hold nothing of the note.
    const own = root.closest(".is-collapsed");
    const folded = [...(own ? [own] : []), ...Array.from(root.querySelectorAll(".is-collapsed"))];
    return folded.flatMap((element): SourceSpan[] => {
        const section = sectionOf(element);
        const info = section && range.intersectsNode(element) ? sectionSource(section) : null;
        if (!section || info?.path !== path || !info.lines) return [];
        const lines = lineRange(raw, info.lines.start, info.lines.end);
        const heading = element === section ? section.querySelector("h1, h2, h3, h4, h5, h6") : null;
        if (heading) {
            // Up to the next heading of its rank.
            const rank = Number(heading.tagName[1]);
            const next = readNote(raw).lines.find(
                (line) =>
                    line.start > lines.end &&
                    line.text &&
                    (raw.slice(line.start, line.content).match(/^ {0,3}(#{1,6})/)?.[1].length ?? 7) <= rank
            );
            return [{ start: lines.end, end: next?.start ?? raw.length }];
        }
        if (!element.matches(".callout, li")) return [];
        const hidden = Array.from(element.children).filter((child) => child.matches(".callout-content, ul, ol"));
        const rendered = readRendered(section);
        const alignment = new Alignment(rendered, visibleCharacters(raw, lines.start, lines.end));
        return hidden.flatMap((child) => {
            const inside = rendered.flatMap((c, index) => (child.contains(c.node) ? [index] : []));
            if (!inside.length) return [];
            const found = alignment.locate(inside[0], inside[inside.length - 1]);
            return found ? [found] : [];
        });
    });
}

/** The letters and digits of the text `range` covers, without a footnote's number. */
export function selectedWords(range: Range): string {
    const common = range.commonAncestorContainer;
    const top = common.nodeType === 3 ? common.parentNode : common;
    if (!top) return "";
    return wordsOf(readRendered(top).filter((c) => isSelected(range, c))).normalize("NFC");
}

/**
 * Whether the source `start`–`end` shows the `words` selected, neither more nor
 * fewer. Numbers only count when there is nothing else to go by: Obsidian and
 * other plugins add some of their own, such as a footnote's.
 */
export function showsWords(raw: string, start: number, end: number, words: string): boolean {
    const shown = visibleWords(raw, start, end).normalize("NFC");
    const letters = (text: string) => text.replace(/\p{N}+/gu, "");
    return letters(shown) === letters(words) && (letters(words) !== "" || shown === words);
}

/** The letters and digits a stretch of source shows once rendered. */
export function visibleWords(raw: string, start: number, end: number): string {
    return wordsOf(visibleCharacters(raw, start, end));
}

/** What a stretch of source shows once rendered, without white space. */
export function visibleText(raw: string, start: number, end: number): string {
    return visibleCharacters(raw, start, end)
        .map(({ char }) => char)
        .join("");
}
