// Which characters of a note's Markdown show in Reading view, and which source
// character each rendered one is.
//
// A selection is made in the rendered text and has to be written into the
// source. Searching the source for text like the selection's is a guess: a
// footnote number, a link's address or a repeated sentence is enough to send it
// elsewhere. Here the note is read the way Obsidian reads it, the two texts of
// the same block are laid side by side, and every rendered character gets the
// offset it came from. The same reading says where a highlight can be written:
// on text that shows, never on a code fence, a rule or a comment between two
// selected paragraphs.

import { highlightMarkerPairs } from "./colors";
import { parseFootnotes } from "./highlights";
import { referenceName, scan } from "./inlineParser";

/** A character that shows, with where its source starts and ends. */
export interface VisibleCharacter {
    char: string;
    start: number;
    end: number;
    /**
     * Shows, but cannot be highlighted: code and HTML blocks, where `==` is
     * text, display math, and a callout's title when the note writes none.
     */
    fixed?: true;
}

/**
 * Characters of the private use area that stand, on both sides, for what shows
 * as something other than its source text.
 */
export const MATH_MARK = "\ue000";
export const MEDIA_MARK = "\ue001";
export const FOOTNOTE_MARK = "\ue002";

/** White space and the characters that draw nothing: they differ between the two texts. */
const UNSEEN = /[\s\u00ad\u200b\u2060\ufeff]|\u200c|\u200d|\ufe0e|\ufe0f/;

export function isSeen(char: string): boolean {
    return !UNSEEN.test(char);
}

const entities = new Map<string, string | null>();

/** What `&name;` shows, or null when it names nothing and shows as written. */
function decodeEntity(entity: string): string | null {
    let decoded = entities.get(entity);
    if (decoded === undefined) {
        const text = new DOMParser().parseFromString(entity, "text/html").documentElement.textContent ?? "";
        decoded = text === entity ? null : text;
        entities.set(entity, decoded);
    }
    return decoded;
}

/** A footnote: a `[^id]:` definition, or the text of an inline `^[note]`. */
export interface NoteFootnote {
    start: number;
    end: number;
    inline: boolean;
    characters: VisibleCharacter[];
}

export interface NoteLine {
    start: number;
    /** Without the line break. */
    end: number;
    /** Text that Markdown is read in, as opposed to code, HTML or nothing. */
    text: boolean;
    /** Where the text starts, after `> `, `- `, `## ` and the like. */
    content: number;
    /** Starts a paragraph, an item or a heading, rather than carrying one on. */
    opens: boolean;
    /** A row of a table. */
    row: boolean;
}

export interface ReadNote {
    lines: NoteLine[];
    /** The text of the note, without its inline footnotes. */
    characters: VisibleCharacter[];
    /** The footnotes that show, in the order Obsidian numbers them. */
    footnotes: NoteFootnote[];
    /** Every footnote definition, shown or not. */
    definitions: { start: number; end: number }[];
    references: Set<string>;
}

const QUOTE = /^[ \t]*(?:>[ \t]?)+/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const OPENING_FENCE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)]|\[\^[^\]\s]+\]:)[ \t]+)*(`{3,}(?!.*`)|~{3,})/;
const LIST_MARK = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
/** What opens the text of a line. One can follow another: `[^1]: 15. Title`, `- # Title`. */
const PREFIX =
    /^[ \t]*(?:\[\^[^\]\s]+\]:[ \t]*)?(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)(?:\[.\](?:[ \t]+|$))?|>[ \t]?)*(?:#{1,6}(?=[ \t]|$))?/;
const CALLOUT = /^[ \t]*\[!([^\][\n|]+)[^\][\n]*\][+-]?[ \t]*/;
const RULE = /^[ \t]*([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const TABLE_RULE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const REFERENCE =
    /^ {0,3}\[([^\]^\n][^\]\n]*)\]:[ \t]*(?:<[^>\n]*>|\S+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;
const HTML_BLOCK =
    /^ {0,3}<\/?(?:address|article|aside|blockquote|body|center|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|nav|ol|optgroup|option|p|param|pre|script|section|style|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$)/i;
const HTML_ALONE = /^ {0,3}<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?>[ \t]*$/;

const count = (text: string, part: string) => text.split(part).length - 1;
const width = (indent: string) => [...indent].reduce((n, char) => (char === "\t" ? n + 4 - (n % 4) : n + 1), 0);

interface Block {
    lines: NoteLine[];
    kind: "text" | "code" | "html" | "math";
}

/** The lines of a note, and the runs of them that are read together. */
function readLines(raw: string): { lines: NoteLine[]; blocks: Block[]; titles: Map<number, string>; names: string[] } {
    const lines: NoteLine[] = [];
    const blocks: Block[] = [];
    // The title Obsidian gives a callout without one, by the end of its line.
    const titles = new Map<number, string>();
    const names: string[] = [];
    const texts: string[] = [];
    for (let start = 0; start <= raw.length; ) {
        const next = raw.indexOf("\n", start);
        const end = next < 0 ? raw.length : next;
        const text = raw.slice(start, end).replace(/\r$/, "");
        texts.push(text);
        lines.push({ start, end: start + text.length, text: false, content: start, opens: true, row: false });
        if (next < 0) break;
        start = next + 1;
    }

    let run: Block | null = null;
    const add = (line: NoteLine, kind: Block["kind"]) => {
        if (run?.kind !== kind || (kind === "text" && run.lines[run.lines.length - 1].row !== line.row)) {
            run = { lines: [], kind };
            blocks.push(run);
        }
        run.lines.push(line);
    };
    // The line where something opened on line `from` closes, or -1.
    const closing = (from: number, mark: string) => {
        for (let k = from; k < texts.length; k++) if (texts[k].includes(mark)) return k;
        return -1;
    };

    let i = 0;
    if (texts[0] === "---") {
        const end = texts.findIndex((text, k) => k > 0 && /^---[ \t]*$/.test(text));
        if (end > 0) i = end + 1;
    }
    // How far the text of the open list item or footnote is indented.
    let indent = 0;
    let afterBlank = true;
    let table = false;
    let quoteDepth = 0;
    for (; i < texts.length; i++) {
        const line = lines[i];
        const quote = texts[i].match(QUOTE)?.[0] ?? "";
        const text = texts[i].slice(quote.length);
        const at = line.start + quote.length;
        const depth = count(quote, ">");
        line.content = at;
        if (!text.trim()) {
            run = null;
            table = false;
            afterBlank = true;
            quoteDepth = depth;
            continue;
        }

        const fence = text.match(OPENING_FENCE)?.[1];
        if (fence) {
            run = null;
            let k = i + 1;
            for (; k < texts.length; k++) {
                const inner = texts[k].match(QUOTE)?.[0] ?? "";
                if (depth && !inner) break;
                const own = depth ? texts[k].slice(inner.length) : texts[k];
                const mark = own.match(FENCE)?.[1] ?? "";
                if (mark[0] === fence[0] && mark.length >= fence.length && !own.trim().slice(mark.length)) break;
                lines[k].content = lines[k].start + (depth ? inner.length : 0);
                add(lines[k], "code");
            }
            i = k < texts.length && depth && !QUOTE.test(texts[k]) ? k - 1 : k;
            run = null;
            afterBlank = true;
            continue;
        }

        const paragraph = !afterBlank && depth <= quoteDepth && lines[i - 1]?.text && !table;
        const code = width(text.match(/^[ \t]*/)?.[0] ?? "") >= indent + 4;
        if (code && !paragraph && !LIST_MARK.test(text)) {
            add(line, "code");
            continue;
        }

        if (/^[ \t]*\$\$/.test(text) && count(text, "$$") % 2 === 1) {
            const end = closing(i + 1, "$$");
            if (end > 0) {
                run = null;
                for (let k = i; k <= end; k++) add(lines[k], "math");
                run = null;
                i = end;
                afterBlank = true;
                continue;
            }
        }
        // A comment that goes on over blank lines. One within a paragraph is
        // read with it.
        const comment =
            /^[ \t]*%%/.test(text) && count(text, "%%") % 2 === 1 ? "%%" : /^[ \t]*<!--/.test(text) ? "-->" : "";
        const commentEnd = comment ? closing(comment === "%%" ? i + 1 : i, comment) : -1;
        if (commentEnd > i) {
            run = null;
            i = commentEnd;
            afterBlank = true;
            continue;
        }

        const name = paragraph ? null : text.match(REFERENCE);
        if (name) {
            names.push(name[1]);
            run = null;
            continue;
        }
        if (HTML_BLOCK.test(text) || (HTML_ALONE.test(text) && !paragraph)) {
            run = null;
            for (; i < texts.length && texts[i].trim(); i++) add(lines[i], "html");
            i--;
            run = null;
            afterBlank = false;
            continue;
        }

        const previous = lines[i - 1];
        const header =
            paragraph && !!previous?.text && (previous.opens || CALLOUT.test(texts[i - 2]?.replace(QUOTE, "") ?? ""));
        if (!table && header && text.includes("|") && TABLE_RULE.test(text) && texts[i - 1].includes("|")) {
            table = true;
            previous.row = true;
            const own: Block | null = run;
            if (own && own.lines.length > 1) {
                own.lines.pop();
                run = null;
                add(previous, "text");
            }
            continue;
        }
        if (table && text.includes("|")) {
            line.text = true;
            line.row = true;
            add(line, "text");
            continue;
        }
        table = false;
        if (RULE.test(text) || (paragraph && UNDERLINE.test(text))) {
            run = null;
            afterBlank = true;
            continue;
        }

        const callout = depth ? text.match(CALLOUT) : null;
        const prefix = (callout ?? text.match(PREFIX))?.[0] ?? "";
        if (callout && callout[0].length === text.length) {
            const kind = callout[1].trim().replace(/-/g, " ").toLowerCase();
            titles.set(line.end, kind.charAt(0).toUpperCase() + kind.slice(1));
        }
        line.text = true;
        line.content = at + prefix.length;
        line.opens = !paragraph || !!prefix.trim() || depth !== quoteDepth;
        if (LIST_MARK.test(text)) indent = width(prefix.match(LIST_MARK)?.[0] ?? "");
        else if (/^[ \t]*\[\^[^\]\s]+\]:/.test(text)) indent = 4;
        else if (afterBlank && !/^[ \t]/.test(text)) indent = 0;
        if (line.opens) run = null;
        add(line, "text");
        // Nothing carries on a heading or the title of a callout.
        const heading = !callout && prefix.endsWith("#");
        if (heading) line.end = line.start + texts[i].replace(/[ \t]+#+[ \t]*$/, "").length;
        afterBlank = heading || callout !== null;
        if (afterBlank) run = null;
        quoteDepth = depth;
    }
    return { lines, blocks, titles, names };
}

/** Reads the text lines of one block, and adds what shows to `out`. */
function readInline(
    raw: string,
    from: number,
    to: number,
    lines: NoteLine[],
    references: Set<string>,
    out: VisibleCharacter[],
    inlineNotes: { start: number; end: number }[]
): void {
    const text = raw.slice(from, to);
    const hidden = new Uint8Array(text.length);
    // Characters no later rule may read as markup: code and escapes.
    const literal = new Uint8Array(text.length);
    // What starts at an offset and shows as one thing, up to where it ends.
    const shownAs = new Map<number, string>();
    const standing = new Map<number, { char: string; end: number }>();
    const hide = (a: number, b: number) => hidden.fill(1, Math.max(0, a), Math.max(0, b));
    const stand = (char: string, start: number, end: number) => {
        standing.set(start, { char, end });
        hide(start, end);
    };
    let previousEnd = 0;
    for (const line of lines) {
        hide(previousEnd, line.content - from);
        previousEnd = line.end - from;
    }
    hide(previousEnd, text.length);

    const found = scan(text, { references });
    for (const [a, b] of found.atoms) {
        if (hidden[a]) continue;
        const own = text.slice(a, b);
        if (own[0] === "\\") {
            hide(a, a + 1);
            literal[a + 1] = 1;
        } else if (own[0] === "`") {
            const ticks = own.match(/^`+/)?.[0].length ?? 0;
            hide(a, a + ticks);
            hide(b - ticks, b);
            literal.fill(1, a + ticks, b - ticks);
        } else if (own.startsWith("![")) stand(MEDIA_MARK, a, b);
        else if (own.startsWith("[[")) {
            const inner = own.slice(2, -2);
            const bar = inner.indexOf("|");
            // `[[Note#Part]]` shows as "Note > Part", `[[#Part]]` as "Part".
            if (bar < 0) {
                for (const hash of inner.matchAll(/#/g)) {
                    if (hash.index === 0) hide(a + 2, a + 3);
                    else shownAs.set(a + 2 + hash.index, ">");
                }
            }
            hide(a, a + 2 + (bar + 1));
            hide(b - 2, b);
            literal.fill(1, a + 2 + (bar + 1), b - 2);
        } else if (own.startsWith("[^")) stand(FOOTNOTE_MARK, a, b);
        else if (own[0] === "[") {
            hide(a, a + 1);
            hide(a + own.indexOf("]"), b);
        } else if (own[0] === "$") stand(MATH_MARK, a, b);
        else if (/^<(?:https?:|mailto:|[^\s<>@/]+@)/.test(own)) {
            hide(a, a + 1);
            hide(b - 1, b);
        } else if (own[0] === "<" || own.startsWith("%%") || /^\s\^/.test(own)) hide(a, b);
    }
    for (const link of found.links) {
        if (hidden[link.start]) continue;
        hide(link.start, link.textStart);
        hide(link.textEnd, link.end);
    }
    for (const note of found.notes) {
        if (hidden[note.start]) continue;
        stand(FOOTNOTE_MARK, note.start, note.end);
        inlineNotes.push({ start: from + note.textStart, end: from + note.textEnd });
    }

    for (const line of lines) {
        const start = line.content - from;
        const end = line.end - from;
        // A line break written as a backslash.
        if (text[end - 1] === "\\" && !literal[end - 1] && line !== lines[lines.length - 1]) hide(end - 1, end);
        for (const pair of highlightMarkerPairs(text.slice(start, end))) {
            hide(start + pair.open, start + pair.openEnd);
            hide(start + pair.close, start + pair.close + 2);
        }
        if (line.row) {
            for (let k = start; k < end; k++) if (text[k] === "|" && !literal[k]) hidden[k] = 1;
        }
    }

    const push = (chars: string, start: number, end: number) => {
        for (const char of chars) if (isSeen(char)) out.push({ char, start: from + start, end: from + end });
    };
    for (let k = 0; k < text.length; ) {
        const mark = standing.get(k);
        if (mark) {
            push(mark.char, k, mark.end);
            k = mark.end;
            continue;
        }
        if (hidden[k]) {
            k++;
            continue;
        }
        const char = String.fromCodePoint(text.codePointAt(k) ?? 0);
        // An emoji's variation belongs to the character before it.
        const last = out[out.length - 1];
        if (/[\ufe0e\ufe0f\u200d]/.test(char) && last?.end === from + k) last.end += char.length;
        const entity = char === "&" && !literal[k] ? text.slice(k, k + 34).match(/^&#?\w+;/)?.[0] : undefined;
        const decoded = entity ? decodeEntity(entity) : null;
        if (entity && decoded !== null) {
            push(decoded, k, k + entity.length);
            k += entity.length;
            continue;
        }
        push(shownAs.get(k) ?? char, k, k + char.length);
        k += char.length;
    }
}

function read(raw: string): ReadNote {
    const { lines, blocks, titles, names } = readLines(raw);
    const references = new Set(names.map(referenceName));
    const characters: VisibleCharacter[] = [];
    const inline: { start: number; end: number }[] = [];
    const fixed = (text: string, start: number, end: number) => {
        for (const char of text) if (isSeen(char)) characters.push({ char, start, end, fixed: true });
    };
    for (const block of blocks) {
        const last = block.lines[block.lines.length - 1];
        if (block.kind === "math") fixed(MATH_MARK, block.lines[0].start, last.end);
        else if (block.kind === "text") {
            const from = block.lines[0].start;
            readInline(raw, from, last.end, block.lines, references, characters, inline);
            for (const line of block.lines) {
                const title = titles.get(line.end);
                if (title) fixed(title, line.end, line.end);
            }
        } else {
            for (const line of block.lines) {
                const text = raw.slice(line.content, line.end);
                const tags = block.kind === "html" ? [...text.matchAll(/<[^<>]*>/g)] : [];
                for (let k = 0; k < text.length; ) {
                    const tag = tags.find((m) => m.index === k);
                    if (tag) {
                        k += tag[0].length;
                        continue;
                    }
                    const char = String.fromCodePoint(text.codePointAt(k) ?? 0);
                    fixed(char, line.content + k, line.content + k + char.length);
                    k += char.length;
                }
            }
        }
    }

    // Obsidian numbers footnotes as it comes to them, and the ones referred to
    // in a footnote after those of the text.
    const defined = parseFootnotes(raw);
    const definitions = [...defined.values()].map(({ start, end }) => ({ start, end }));
    const inDefinition = (at: number) => definitions.some((d) => at >= d.start && at < d.end);
    const footnotes: NoteFootnote[] = [];
    const seen = new Set<string>();
    const visit = (own: VisibleCharacter[]) => {
        for (const { char, start, end } of own) {
            if (char !== FOOTNOTE_MARK) continue;
            const id = raw.slice(start, end).match(/^\[\^([^\]\s]+)\]$/)?.[1];
            if (id !== undefined) {
                const definition = defined.get(id);
                if (!definition || seen.has(id)) continue;
                seen.add(id);
                const range = { start: definition.start, end: definition.end };
                footnotes.push({ ...range, inline: false, characters: between(characters, range.start, range.end) });
                continue;
            }
            const range = inline.find((note) => note.start === start + 2);
            if (!range) continue;
            const text: VisibleCharacter[] = [];
            const line = { ...range, text: true, content: range.start, opens: true, row: false };
            readInline(raw, range.start, range.end, [line], references, text, inline);
            footnotes.push({ ...range, inline: true, characters: text });
        }
    };
    visit(characters.filter((c) => c.char === FOOTNOTE_MARK && !inDefinition(c.start)));
    for (let k = 0; k < footnotes.length; k++) visit(footnotes[k].characters);
    return { lines, characters, footnotes, definitions, references };
}

/** The part of `characters`, in the order of the source, within `from`–`to`. */
export function between(characters: VisibleCharacter[], from: number, to: number): VisibleCharacter[] {
    let low = 0;
    let high = characters.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (characters[middle].start < from) low = middle + 1;
        else high = middle;
    }
    let end = low;
    while (end < characters.length && characters[end].start < to) end++;
    return characters.slice(low, end);
}

let latest: { raw: string; note: ReadNote } | null = null;

/** A note read as Obsidian shows it. The last one is kept: an action reads it several times. */
export function readNote(raw: string): ReadNote {
    if (latest?.raw !== raw) latest = { raw, note: read(raw) };
    return latest.note;
}

/**
 * The characters of `raw` between `from` and `to` that Reading view shows.
 * White space is left out; a formula, an image and a footnote's number are one
 * character each. Emphasis markers are left in: `align` steps over them.
 */
export function visibleCharacters(raw: string, from: number, to: number): VisibleCharacter[] {
    const note = readNote(raw);
    const inside = note.footnotes.find((own) => own.inline && from >= own.start && to <= own.end);
    return between(inside?.characters ?? note.characters, from, to);
}

/** How far the two texts may differ before they are taken not to be the same. */
const MAX_EDITS = 2500;

/**
 * For each character of `rendered`, the index in `source` it corresponds to, or
 * -1. The shortest edit between the two (Myers), so that markup left in the
 * source is stepped over and everything else pairs in order. Null when they
 * have too little in common.
 */
export function align(rendered: string[], source: string[]): Int32Array | null {
    const n = rendered.length;
    const m = source.length;
    const result = new Int32Array(n).fill(-1);
    let head = 0;
    while (head < n && head < m && rendered[head] === source[head]) result[head] = head++;
    let tail = 0;
    while (tail < n - head && tail < m - head && rendered[n - 1 - tail] === source[m - 1 - tail]) {
        result[n - 1 - tail] = m - 1 - tail;
        tail++;
    }
    const a = rendered.slice(head, n - tail);
    const b = source.slice(head, m - tail);
    if (!a.length || !b.length) return result;

    const limit = Math.min(MAX_EDITS, a.length + b.length);
    const reach = new Int32Array(2 * limit + 3);
    const middle = limit + 1;
    const trace: Int32Array[] = [];
    let edits = -1;
    for (let d = 0; d <= limit && edits < 0; d++) {
        trace.push(reach.slice(middle - d - 1, middle + d + 2));
        for (let k = -d; k <= d; k += 2) {
            const down = k === -d || (k !== d && reach[middle + k - 1] < reach[middle + k + 1]);
            let x = down ? reach[middle + k + 1] : reach[middle + k - 1] + 1;
            let y = x - k;
            while (x < a.length && y < b.length && a[x] === b[y]) {
                x++;
                y++;
            }
            reach[middle + k] = x;
            if (x >= a.length && y >= b.length) {
                edits = d;
                break;
            }
        }
    }
    if (edits < 0) return null;

    // Back along the way it came.
    let x = a.length;
    let y = b.length;
    for (let d = edits; d >= 0; d--) {
        const before = trace[d];
        const get = (k: number) => before[k + d + 1];
        const k = x - y;
        const down = k === -d || (k !== d && get(k - 1) < get(k + 1));
        const previousK = down ? k + 1 : k - 1;
        const previousX = d === 0 ? 0 : get(previousK);
        const previousY = d === 0 ? 0 : previousX - previousK;
        while (x > previousX && y > previousY) {
            x--;
            y--;
            result[head + x] = head + y;
        }
        x = previousX;
        y = previousY;
    }
    return result;
}
