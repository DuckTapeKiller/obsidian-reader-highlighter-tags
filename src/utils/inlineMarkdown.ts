// Where a highlight's `==` markers can go without changing how the rest of the
// line renders.
//
// Highlighting part of a bold, italic or struck-through span, or a selection
// that runs into or out of one, must keep each `**`, `*`, `_` or `~~` with its
// partner. `**one two**` with `one` selected becomes `**==one== two**`, and
// `novela *Pablo y Virginia*` with `novela Pablo` selected becomes
// `==novela== *==Pablo== y Virginia*`. The same goes for a link's address and
// for HTML tags.
//
// Code spans, wikilinks, addresses, math, tags, comments, footnotes and escapes
// never delimit anything, and a highlight never starts or ends inside one: a
// marker there would show as text. Obsidian ends a highlight at the first `==`
// after it starts, even one in code or in an address, so whatever holds one is
// left out of the highlight.

import { highlightMarkerPairs } from "./colors";
import { emphasisPairs, scan, type DelimiterPair, type InlineContext, type Wrapper } from "./inlineParser";

export { emphasisPairs };

/**
 * Stands where a marker of a highlight taken in was, and is not written. It
 * keeps what the marker kept apart: a tag and the word highlighted after it.
 */
export const REMOVED = "\ue010";

const WHITESPACE = /[\s\ue010]/u;
const WORD = /[\p{L}\p{N}]/u;

const asPair = (wrapper: Wrapper): DelimiterPair => ({
    char: "",
    open: [wrapper.start, wrapper.textStart],
    close: [wrapper.textEnd, wrapper.end],
});

/** What stands in `line` and what pairs around its text. */
function structure(line: string, context: InlineContext) {
    const scanned = scan(line, context);
    return {
        // The text of an inline footnote shows elsewhere: it goes whole too.
        atoms: [...scanned.atoms, ...scanned.notes.map((note): [number, number] => [note.start, note.end])],
        wrappers: [
            ...emphasisPairs(line, context, scanned),
            ...scanned.links.map(asPair),
            ...scanned.elements.map(asPair),
        ],
        links: scanned.links,
        brackets: scanned.brackets,
        addresses: scanned.addresses,
    };
}

/**
 * `[start, end)` of `line` with the markup the selected text stands in: the
 * `**` on both sides of a bold word, the address of a link selected whole. A
 * delimiter is taken in only with its partner. Code spans, wikilinks, addresses
 * and escapes, which cannot hold a marker, are taken in whole when the
 * selection reaches into one.
 */
export function withMarkup(line: string, start: number, end: number, context: InlineContext = {}): [number, number] {
    const { atoms, wrappers } = structure(line, context);
    for (let changed = true; changed; ) {
        changed = false;
        for (const [a, b] of atoms) {
            if ((a < start && start < b) || (a < end && end < b)) {
                start = Math.min(start, a);
                end = Math.max(end, b);
                changed = true;
            }
        }
        for (const { open, close } of wrappers) {
            if (open[1] < start || close[0] > end || (open[0] >= start && close[1] <= end)) continue;
            // Something of the text between the two has to be selected.
            if (open[1] > end || close[0] < start) continue;
            if (open[1] > start && open[0] < start) continue;
            start = Math.min(start, open[0]);
            end = Math.max(end, close[1]);
            changed = true;
        }
    }
    return [start, end];
}

/**
 * The stretches of `[start, end)` in `line` to wrap in `==`.
 *
 * Anything that pairs with a partner outside the selection — a delimiter, a
 * square bracket, a link's syntax, an HTML tag — is left out, splitting the
 * highlight around it, so every pair stays wholly inside one highlight or
 * wholly outside. A stretch never starts or ends inside a code span, escape,
 * address or the like: it takes the construct whole, or leaves it out where it
 * reaches past the selection. Whitespace at either end of a stretch stays
 * outside its markers. When the selection holds words, stretches left with only
 * punctuation — a `),` taken in after a closing `*` — are dropped.
 */
export function highlightSegments(
    line: string,
    start: number,
    end: number,
    context: InlineContext = {}
): [number, number][] {
    const { atoms, wrappers, links, brackets, addresses } = structure(line, context);
    const cut = new Set<number>([...(context.paired ?? [])].filter((k) => k >= start && k < end));
    const leaveOut = (from: number, to: number) => {
        for (let k = Math.max(from, start); k < Math.min(to, end); k++) cut.add(k);
    };
    const cutPartial = ({ open, close }: Pick<DelimiterPair, "open" | "close">) => {
        const overlaps = open[0] < end && close[1] > start;
        if (!overlaps || (start <= open[0] && close[1] <= end)) return;
        leaveOut(...open);
        leaveOut(...close);
    };
    wrappers.forEach(cutPartial);
    for (const [open, close] of brackets) cutPartial({ open: [open, open + 1], close: [close, close + 1] });
    for (const [a, b] of atoms) if (/\S==/.test(line.slice(a, b))) leaveOut(a, b);
    for (const link of links) {
        if (!line.slice(link.textEnd, link.end).includes("==")) continue;
        leaveOut(link.start, link.textStart);
        leaveOut(link.textEnd, link.end);
    }

    const segments: [number, number][] = [];
    for (let i = start; i < end; ) {
        if (cut.has(i)) {
            i++;
            continue;
        }
        let j = i;
        while (j < end && !cut.has(j)) j++;
        let a = i;
        let b = j;
        // Never start or end inside a construct that has to stay whole: take
        // it in when it lies within the selection, leave it out when it
        // reaches past it.
        for (const [x, y] of atoms) {
            if (x < a && a < y) a = x >= start && !cut.has(x) ? x : y;
            if (x < b && b < y) b = y <= end && !cut.has(y - 1) ? y : x;
        }
        // A marker straight after an address would be part of it, and so would
        // one after the full stop that follows.
        for (const address of addresses) if (address.end <= a && a < address.tail) a = Math.min(address.tail, b);
        while (a < b && WHITESPACE.test(line[a])) a++;
        while (b > a && WHITESPACE.test(line[b - 1])) b--;
        if (a < b) segments.push([a, b]);
        i = j;
    }

    // Widening can make neighbours touch; join them.
    segments.sort((x, y) => x[0] - y[0]);
    const joined: [number, number][] = [];
    for (const s of segments) {
        const last = joined[joined.length - 1];
        if (last && s[0] < last[1]) last[1] = Math.max(last[1], s[1]);
        else joined.push([s[0], s[1]]);
    }

    const hasWord = (s: [number, number]) => WORD.test(line.slice(s[0], s[1]));
    return joined.some(hasWord) ? joined.filter(hasWord) : joined;
}

/** A line with markers written in it, and where each of its characters is from. */
interface Written {
    text: string;
    /** The position in the original line, or -1 for what was written here. */
    origin: number[];
    /** Twice the segment's number for its opening marker, one more for its closing one, else -1. */
    marker: number[];
}

/** Write `line` with each of `segments` wrapped in `open` and `==`, and `insert` at its position. */
function applySegments(
    line: string,
    segments: [number, number][],
    open: string,
    insert: { at: number; text: string } | null,
    real: Set<number>
): Written {
    const written: Written = { text: "", origin: [], marker: [] };
    const push = (text: string, from: number, marker: number) => {
        for (let k = 0; k < text.length; k++) {
            written.text += text[k];
            written.origin.push(from >= 0 ? from + k : -1);
            written.marker.push(marker);
        }
    };
    // A `=` of the text that would touch a marker reads as part of it.
    const touching = new Set<number>();
    const escapes = new Set<number>();
    for (const m of line.matchAll(/\\[!-/:-@[-`{-~]/g)) if (line[m.index + 1] === "=") escapes.add(m.index);
    const touch = (k: number, step: number) => {
        for (; line[k] === "=" && !real.has(k); k += step) {
            touching.add(k);
            if (escapes.has(k - 1)) return;
        }
    };
    for (const [a, b] of segments) {
        touch(a - 1, -1);
        if (line.startsWith("==", a)) touch(a, 1);
        touch(b - 1, -1);
    }
    for (let k = 0; k <= line.length; k++) {
        segments.forEach(([, b], index) => {
            if (b === k) push("==", -1, index * 2 + 1);
        });
        if (insert?.text && insert.at === k) push(insert.text, -1, -1);
        segments.forEach(([a], index) => {
            if (a === k) push(open, -1, index * 2);
        });
        if (k === line.length) break;
        if (line[k] === REMOVED) continue;
        if (escapes.has(k) && touching.has(k + 1)) continue;
        if (touching.has(k)) push("&#61;", -1, -1);
        else push(line[k], k, -1);
    }
    return written;
}

/**
 * Escape any `==` already in the line that would pair with a marker written
 * here. A `==` with no partner is plain text, but Obsidian pairs it with the
 * next marker it can: `a ==b == c and ==more==` highlights from `b` to
 * `more`. `\=\=` reads the same and cannot pair; `\==` could still close a
 * highlight. A highlight that was already in the line is never touched.
 */
function protectMarkers(line: string, written: Written, real: Set<number>, context: InlineContext): void {
    const splice = (at: number, length: number, text: string) => {
        written.text = written.text.slice(0, at) + text + written.text.slice(at + length);
        const none = Array.from(text, () => -1);
        written.origin.splice(at, length, ...none);
        written.marker.splice(at, length, ...none);
    };
    for (let guard = 0; guard < 50; guard++) {
        const own = (k: number) => written.marker[k] >= 0;
        const mixed = highlightMarkerPairs(written.text).find((pair) => own(pair.open) !== own(pair.close));
        if (!mixed) break;
        const stray = own(mixed.open) ? mixed.close : mixed.open;
        if (written.origin[stray] < 0 || real.has(written.origin[stray])) break;
        const slashes = written.text.slice(0, stray).match(/\\*$/)?.[0].length ?? 0;
        if (slashes % 2) splice(stray - 1, 3, "\\=\\=");
        else splice(stray, 2, "\\=\\=");
    }
    // The `_` of `snake_case_name` cannot close before a letter, but it can
    // before a marker.
    const { key, pairs } = pairsOf(line, context);
    const paired = new Set(pairs.flatMap(({ open, close }) => [...range(...open), ...range(...close)]));
    for (let guard = 0; guard < 50; guard++) {
        const wrong = pairsOf(written.text, contextOf(written, context)).pairs.find(
            (pair) =>
                pair.char !== "=" &&
                !pairs.some((own) => key(own) === key(pair, written.origin)) &&
                written.origin[pair.open[0]] >= 0
        );
        if (!wrong) break;
        const [a, b] = wrong.close;
        const [c, d] = wrong.open;
        // Of the two, one may still belong to a pair of the text.
        const strays = [...range(a, b).reverse(), ...range(c, d).reverse()].filter(
            (k) => !paired.has(written.origin[k])
        );
        if (!strays.length) break;
        for (const k of strays) {
            written.text = `${written.text.slice(0, k)}\\${written.text.slice(k)}`;
            written.origin.splice(k, 0, -1);
            written.marker.splice(k, 0, -1);
        }
    }
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k);

/** The context of a line, for the line as written. */
function contextOf({ origin }: Written, context: InlineContext): InlineContext {
    const paired = new Set<number>();
    if (context.paired) origin.forEach((from, k) => context.paired?.has(from) && paired.add(k));
    return { ...context, paired };
}

/** The pairs of `text`, and a key that tells one by where it stands, in the original given an `origin`. */
function pairsOf(text: string, context: InlineContext) {
    const key = ({ char, open, close }: DelimiterPair, origin?: number[]) =>
        origin ? `${char}:${origin[open[0]]}:${origin[close[0]]}` : `${char}:${open[0]}:${close[0]}`;
    return { key, pairs: emphasisPairs(text, context) };
}

/**
 * Whether every pair of the original still pairs with the same partner, and
 * each new pair of markers with its own.
 */
function pairsPreserved(line: string, written: Written, count: number, context: InlineContext): boolean {
    const { text, origin, marker } = written;
    const { key, pairs } = pairsOf(line, context);
    const expected = new Set(pairs.map((pair) => key(pair)));
    let markers = 0;
    for (const pair of emphasisPairs(text, contextOf(written, context))) {
        const m = marker[pair.open[0]];
        if (m >= 0) {
            if (pair.char !== "=" || m % 2 !== 0 || marker[pair.close[0]] !== m + 1) return false;
            markers++;
        } else if (!expected.delete(key(pair, origin))) return false;
    }
    return expected.size === 0 && markers === count;
}

/**
 * Where a tag for the highlight starting at `start` can stand: there, unless a
 * letter or a bracket comes straight before, after which Obsidian reads no tag.
 * Then it goes before the word. A tag within a link would break the link.
 */
export function tagPosition(line: string, start: number, context: InlineContext): number {
    const { atoms, wrappers, links, addresses } = structure(line, context);
    let at = start;
    while (at > 0) {
        const around =
            links.find((link) => link.start < at && at < link.end)?.start ??
            atoms.find(([a, b]) => a < at && at < b)?.[0];
        if (around !== undefined) at = around;
        else if (
            /\s/.test(line[at - 1]) ||
            wrappers.some(({ char, open, close }) => (char !== "=" && open[1] === at) || close[1] === at) ||
            // After an address, or another tag, it would be part of it.
            atoms.some(([a, b]) => b === at && line[a] !== "#" && !addresses.some((address) => address.end === b))
        ) {
            break;
        } else at--;
    }
    return at;
}

/**
 * Highlight `[start, end)` of `line`, with `insert` (a tag) written at
 * `start`. Returns the whole line rewritten; as it was when nothing in the
 * stretch can be highlighted.
 *
 * The highlight is split around anything that pairs outside the selection.
 * `context.paired` holds the delimiters of the line whose partner is on another
 * line of the same paragraph — an italic poem spanning its lines. They stay
 * outside the highlight, so the span still pairs. A tag goes no later than
 * `tagBefore`.
 */
export function highlightInLine(
    line: string,
    start: number,
    end: number,
    open: string,
    insert: string,
    context: InlineContext = {},
    tagBefore = Infinity
): string {
    while (start < end && WHITESPACE.test(line[start])) start++;
    while (end > start && WHITESPACE.test(line[end - 1])) end--;
    const segments = highlightSegments(line, start, end, context);
    if (!segments.length) return line;
    const tag = insert ? { at: tagPosition(line, Math.min(segments[0][0], tagBefore), context), text: insert } : null;
    const real = new Set(highlightMarkerPairs(line).flatMap(({ open: a, close: b }) => [a, a + 1, b, b + 1]));
    const write = (parts: [number, number][]) => {
        const written = applySegments(line, parts, open, tag, real);
        protectMarkers(line, written, real, context);
        return { text: written.text, valid: pairsPreserved(line, written, parts.length, context) };
    };
    const split = write(segments);
    if (split.valid) return split.text;
    // Joining two highlights can make a delimiter of what was none: `_a_` and
    // `b` side by side, once the marker between them is gone.
    const apart = segments.flatMap(([a, b]) => {
        const parts: [number, number][] = [];
        let from = a;
        for (let k = a; k <= b; k++) {
            if (k < b && line[k] !== REMOVED) continue;
            if (line.slice(from, k).trim()) parts.push([from, k]);
            from = k + 1;
        }
        return parts;
    });
    const joined = apart.length > segments.length ? write(apart) : split;
    if (joined.valid) return joined.text;
    // Half of what goes on over another line is never taken in.
    if (range(start, end).some((k) => context.paired?.has(k))) return split.text;
    const whole = write([[start, end]]);
    return whole.valid ? whole.text : split.text;
}
