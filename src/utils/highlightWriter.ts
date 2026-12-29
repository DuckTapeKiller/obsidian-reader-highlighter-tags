// Writes a highlight on what a selection covers, and only there.
//
// The stretch of source between the two ends of a selection holds more than
// what was selected: footnote definitions that show at the end of the note,
// code fences, rules, comments, the pipes of a table. Each line, and each cell
// of a table, gets a highlight of its own over the selected characters that
// show in it.

import { COLOR_EMOJI, colorAt, type HighlightColor } from "./colors";
import { parseHighlights } from "./highlights";
import { highlightInLine, REMOVED, tagPosition, withMarkup } from "./inlineMarkdown";
import { emphasisPairs, scan } from "./inlineParser";
import { between, FOOTNOTE_MARK, MEDIA_MARK, readNote, type NoteLine, type ReadNote } from "./visibleSource";
import type { VisibleCharacter } from "./visibleSource";

/** A stretch of a note's source. */
export interface SourceSpan {
    start: number;
    end: number;
}

export interface HighlightOptions {
    /** What to write after the opening `==`, given the colour of a highlight taken in. */
    marker: (merged: HighlightColor | null | undefined) => string;
    /** Tags to write before the highlight. */
    tags: string;
}

/**
 * The characters selected by `spans`. A span of the text covers no footnote
 * definition that happens to lie within it; one that starts in a footnote
 * covers the footnotes it runs over.
 */
function selectedCharacters(note: ReadNote, spans: SourceSpan[]): VisibleCharacter[] {
    const defines = (at: number) => note.definitions.find((d) => at >= d.start && at < d.end);
    return spans.flatMap(({ start, end }) => {
        const inline = note.footnotes.find((own) => own.inline && start >= own.start && end <= own.end);
        if (inline) return between(inline.characters, start, end);
        if (defines(start)) return between(note.characters, start, end);
        const all = between(note.characters, start, end);
        const skipped = note.definitions.filter((d) => d.start < end && d.end > start);
        return skipped.length ? all.filter((c) => !skipped.some((d) => c.start >= d.start && c.start < d.end)) : all;
    });
}

/**
 * The stretch of source, within `spans`, that can be highlighted: null when
 * there is none, only code, an image or the like.
 */
export function highlightable(raw: string, spans: SourceSpan[]): SourceSpan | null {
    const text = selectedCharacters(readNote(raw), spans).filter((c) => !c.fixed && c.char !== MEDIA_MARK);
    if (!text.some((c) => c.char !== FOOTNOTE_MARK)) return null;
    return { start: text[0].start, end: text[text.length - 1].end };
}

/**
 * Where the reference to a footnote can stand for a selection that ends at
 * `end`: there, unless that is inside a link, code, an address or an inline
 * footnote. A reference would break those or show as text, so it goes after.
 */
export function referencePosition(raw: string, end: number): number {
    const note = readNote(raw);
    const index = note.lines.findIndex((own) => own.start < end && end <= own.end);
    if (index < 0) return end;
    const line = note.lines[index];
    const within = line.row ? cellAt(raw, line, end - 1) : { start: line.content, end: line.end };
    const { start, text } = paragraphAt(raw, note, index) ?? {
        start: within.start,
        text: raw.slice(within.start, within.end),
    };
    const { atoms, links, notes, addresses } = scan(text, { references: note.references });
    const whole = [
        ...atoms.map(([a, b]): [number, number] => [a + 1, b]),
        ...[...links, ...notes].map((own): [number, number] => [own.textStart, own.end]),
        // Straight after an address it would be read as part of it.
        ...addresses.map((own): [number, number] => [own.start + 1, own.tail]),
    ];
    let at = end - start;
    for (let moved = true; moved; ) {
        moved = false;
        for (const [a, b] of whole) {
            if (a > at || at >= b) continue;
            at = b;
            moved = true;
        }
        // Between two asterisks it would change what each of them pairs with.
        while (at > 0 && at < text.length && text[at] === text[at - 1] && "*_=~".includes(text[at])) {
            at++;
            moved = true;
        }
    }
    return start + at;
}

/** The part of a line, or of a table's row, that takes a highlight of its own. */
interface Unit extends SourceSpan {
    /** The first characters selected in it, and the last. */
    from: number;
    to: number;
    line: number;
}

/** The cell of the table row `line` that holds `at`. Only an unescaped pipe ends one. */
function cellAt(raw: string, line: NoteLine, at: number): SourceSpan {
    let start = line.content;
    for (let k = line.content; k < line.end; k++) {
        if (raw[k] === "\\") k++;
        else if (raw[k] === "|") {
            if (k >= at) return { start, end: k };
            start = k + 1;
        }
    }
    return { start, end: line.end };
}

/** The units the characters fall in, in the order of the source. */
function unitsOf(raw: string, note: ReadNote, characters: VisibleCharacter[]): Unit[] {
    const units = new Map<number, Unit>();
    let index = 0;
    for (const { start, end } of characters) {
        if (note.lines[index].start > start) index = 0;
        while (index + 1 < note.lines.length && note.lines[index + 1].start <= start) index++;
        const line = note.lines[index];
        const inline = note.footnotes.find((own) => own.inline && start >= own.start && end <= own.end);
        const span = inline ?? (line.row ? cellAt(raw, line, start) : { start: line.content, end: line.end });
        const unit = units.get(span.start);
        if (!unit) units.set(span.start, { start: span.start, end: span.end, from: start, to: end, line: index });
        else {
            unit.from = Math.min(unit.from, start);
            unit.to = Math.max(unit.to, end);
        }
    }
    return [...units.values()].sort((a, b) => a.start - b.start);
}

/** A highlight that starts on one line of a paragraph and ends on another. */
interface AcrossMark extends SourceSpan {
    openEnd: number;
    color: HighlightColor | null;
}

/**
 * The paragraph around line `index`, when it has more lines than that one. What
 * stands before each line is not part of the text; it is blanked, so that
 * offsets stay put.
 */
function paragraphAt(raw: string, note: ReadNote, index: number): { start: number; text: string } | null {
    let first = index;
    while (first > 0 && !note.lines[first].opens && note.lines[first - 1].text) first--;
    let last = index;
    while (last + 1 < note.lines.length && note.lines[last + 1].text && !note.lines[last + 1].opens) last++;
    if (first === last || note.lines[index].row) return null;
    const start = note.lines[first].content;
    let text = "";
    for (let k = first; k <= last; k++) {
        const line = note.lines[k];
        text += (k > first ? "\n" : "").padEnd(line.content - start - text.length, " ");
        text += raw.slice(line.content, line.end);
    }
    return { start, text };
}

/** What starts on one line of a paragraph and ends on another. */
interface Across {
    /** The delimiters and the syntax whose partner is on another line. */
    paired: Set<number>;
    marks: AcrossMark[];
    links: SourceSpan[];
}

function acrossLines(raw: string, note: ReadNote, index: number): Across {
    const paired = new Set<number>();
    const marks: AcrossMark[] = [];
    const links: SourceSpan[] = [];
    const paragraph = paragraphAt(raw, note, index);
    if (!paragraph) return { paired, marks, links };
    const { start, text } = paragraph;
    const context = { references: note.references };
    const scanned = scan(text, context);
    // The syntax of a link or an element written over several lines, and all of
    // what cannot hold a highlight.
    const leave = (a: number, b: number) => {
        for (let k = a; k < b; k++) paired.add(start + k);
    };
    for (const own of [...scanned.links, ...scanned.elements]) {
        if (!text.slice(own.start, own.end).includes("\n")) continue;
        leave(own.start, own.textStart);
        leave(own.textEnd, own.end);
    }
    for (const own of scanned.links) {
        if (text.slice(own.start, own.end).includes("\n"))
            links.push({ start: start + own.start, end: start + own.end });
    }
    for (const [a, b] of scanned.atoms) if (text.slice(a, b).includes("\n")) leave(a, b);
    for (const own of scanned.notes) if (text.slice(own.start, own.end).includes("\n")) leave(own.start, own.end);

    for (const pair of emphasisPairs(text, context, scanned)) {
        if (!text.slice(pair.open[1], pair.close[0]).includes("\n")) continue;
        leave(...pair.open);
        leave(...pair.close);
        if (pair.char !== "=") continue;
        const { color, length } = colorAt(text, pair.open[1]);
        marks.push({
            start: start + pair.open[0],
            end: start + pair.close[1],
            openEnd: start + pair.open[1] + length,
            color,
        });
    }
    return { paired, marks, links };
}

/**
 * `raw` with what `spans` select highlighted. A highlight the selection
 * overlaps is taken in, with its colour, so extending one leaves one. Null when
 * nothing selected can be highlighted.
 */
export function writeHighlights(raw: string, spans: SourceSpan[], options: HighlightOptions): string | null {
    const note = readNote(raw);
    if (spans.some((span) => inlineNoteAt(note, span) >= 0)) return writeWithNotes(raw, spans, options);
    return writeSpans(raw, spans, options);
}

/** The inline footnote that holds `span`, by its place among the footnotes, or -1. */
function inlineNoteAt(note: ReadNote, { start, end }: SourceSpan): number {
    return note.footnotes.findIndex((own) => own.inline && start >= own.start && end <= own.end);
}

const spanStart = (footnote: SourceSpan | undefined) => footnote?.start ?? 0;

/** A span by the characters it covers, which stay the same whatever is written around them. */
interface Place {
    /** The inline footnote it is in, or -1 for the text. */
    footnote: number;
    from: number;
    to: number;
}

function placeOf(note: ReadNote, span: SourceSpan): Place | null {
    const footnote = inlineNoteAt(note, span);
    const list = footnote < 0 ? note.characters : note.footnotes[footnote].characters;
    const from = list.findIndex((c) => c.start >= span.start);
    let to = from;
    while (to + 1 < list.length && list[to + 1].start < span.end) to++;
    return from < 0 ? null : { footnote, from, to };
}

function spanOf(note: ReadNote, { footnote, from, to }: Place): SourceSpan {
    const list = footnote < 0 ? note.characters : note.footnotes[footnote].characters;
    return { start: list[from].start, end: list[to].end };
}

/**
 * As `writeHighlights`, for spans among which some are in inline footnotes. The
 * text of one stands within a line of the note, and a highlight cannot hold
 * another: the footnotes are written first, and a highlight around one is
 * written again on either side of it.
 */
function writeWithNotes(raw: string, spans: SourceSpan[], options: HighlightOptions): string | null {
    const note = readNote(raw);
    const { highlights } = parseHighlights(raw);
    const around: { place: Place; color: HighlightColor | null }[] = [];
    const inner: Place[] = [];
    const rest: Place[] = [];
    for (const span of spans) {
        const place = placeOf(note, span);
        if (!place) continue;
        (place.footnote < 0 ? rest : inner).push(place);
        if (place.footnote < 0) continue;
        const own = note.footnotes[place.footnote];
        const outer = highlights.find((h) => h.start < own.start && h.end > own.end);
        const outerPlace = outer && placeOf(note, { start: outer.innerStart, end: outer.innerEnd });
        if (outerPlace) around.push({ place: outerPlace, color: outer.color });
    }
    let text = raw;
    const at = (place: Place) => spanOf(readNote(text), place);
    for (const { place } of around) text = removeHighlights(text, [at(place)]) ?? text;
    for (const place of inner) text = writeSpans(text, [at(place)], options) ?? text;
    for (const { place, color } of around) {
        const marker = () => `==${color ? COLOR_EMOJI[color] : ""}`;
        text = writeSpans(text, [at(place)], { marker, tags: "" }) ?? text;
    }
    if (rest.length) text = writeSpans(text, rest.map(at), options) ?? text;
    return text === raw ? null : text;
}

function writeSpans(raw: string, spans: SourceSpan[], options: HighlightOptions): string | null {
    const note = readNote(raw);
    let characters = selectedCharacters(note, spans).filter((c) => !c.fixed && c.char !== MEDIA_MARK);
    if (!characters.some((c) => c.char !== FOOTNOTE_MARK)) return null;

    let merged: HighlightColor | null | undefined;
    // A highlight that runs over several lines is written again line by line.
    const across = new Map<number, ReturnType<typeof acrossLines>>();
    const readAcross = (units: Unit[]) => {
        for (const { line } of units) if (!across.has(line)) across.set(line, acrossLines(raw, note, line));
    };
    let units = unitsOf(raw, note, characters);
    readAcross(units);
    const dropped = new Set<number>();
    for (const { marks } of across.values()) {
        for (const mark of marks) {
            if (dropped.has(mark.start) || !characters.some((c) => c.start >= mark.start && c.end <= mark.end))
                continue;
            for (let k = mark.start; k < mark.openEnd; k++) dropped.add(k);
            dropped.add(mark.end - 2).add(mark.end - 1);
            merged ??= mark.color;
            characters = [
                ...characters,
                ...between(note.characters, mark.openEnd, mark.end - 2).filter(
                    (c) => !c.fixed && c.char !== MEDIA_MARK
                ),
            ];
        }
    }
    if (dropped.size) {
        units = unitsOf(raw, note, characters);
        readAcross(units);
    }

    const existing = parseHighlights(raw).highlights;
    const edits = units.map((unit) => {
        const text = raw.slice(unit.start, unit.end);
        const paired = new Set([...(across.get(unit.line)?.paired ?? [])].map((k) => k - unit.start));
        const context = { paired, references: note.references };
        let [from, to] = withMarkup(text, unit.from - unit.start, unit.to - unit.start, context);
        const own = existing
            .filter((h) => h.start >= unit.start && h.end <= unit.end)
            // One in an inline footnote of the line is no part of the text.
            .filter((h) => spanStart(note.footnotes[inlineNoteAt(note, h)]) <= unit.start)
            .map((h) => ({ ...h, start: h.openTagStart - unit.start, end: h.closeTagEnd - unit.start }));
        const taken = new Set<number>([...dropped].map((k) => k - unit.start));
        for (let changed = true; changed; ) {
            changed = false;
            for (const h of own) {
                if (h.start >= to || h.end <= from || taken.has(h.start)) continue;
                if (merged === undefined) merged = h.color;
                for (let k = h.openTagStart; k < h.openTagEnd; k++) taken.add(k - unit.start);
                for (let k = h.closeTagStart; k < h.closeTagEnd; k++) taken.add(k - unit.start);
                from = Math.min(from, h.start);
                to = Math.max(to, h.end);
                changed = true;
            }
        }
        return { unit, text, context, from, to, taken };
    });

    const marker = options.marker(merged);
    let out = raw;
    let tagged = -1;
    const inserts: { start: number; end: number; text: string }[] = [];
    const written = edits.map(({ unit, text, context, from, to, taken }) => {
        // The unit without the markers of the highlights taken in.
        let bare = "";
        const at: number[] = [];
        for (let k = 0; k <= text.length; k++) {
            at.push(bare.length);
            if (k === text.length) break;
            if (!taken.has(k)) bare += text[k];
            else if (!taken.has(k - 1)) bare += REMOVED;
        }
        const paired = new Set(
            [...context.paired].filter((k) => k >= 0 && k < text.length && !taken.has(k)).map((k) => at[k])
        );
        // In a row of a table the tags go once, in its first cell.
        let tags = note.lines[unit.line].row && tagged === unit.line ? "" : options.tags;
        tagged = unit.line;
        // A tag within a link breaks it: one that starts on another line has
        // its tag there, before the link.
        const first = unit.start + from;
        const link = tags && across.get(unit.line)?.links.find((own) => own.start < first && first < own.end);
        let before: number | undefined;
        if (link && link.start >= unit.start) before = at[link.start - unit.start];
        else if (link) {
            const home = note.lines.findIndex((own) => own.start <= link.start && link.start < own.end);
            const { content, end } = note.lines[home];
            if (!edits.some((edit) => edit.unit.line === home)) {
                const place =
                    content +
                    tagPosition(raw.slice(content, end), link.start - content, {
                        references: note.references,
                    });
                if (!inserts.some((own) => own.start === place)) inserts.push({ start: place, end: place, text: tags });
            }
            tags = "";
        }
        return highlightInLine(bare, at[from], at[to], marker, tags, { ...context, paired }, before);
    });
    edits.forEach(({ unit }, k) => inserts.push({ start: unit.start, end: unit.end, text: written[k] }));
    inserts.sort((a, b) => b.start - a.start);
    for (const { start, end, text } of inserts) out = out.slice(0, start) + text + out.slice(end);
    return out === raw && merged === undefined ? null : out;
}

/** `raw` without the highlights that `spans` touch, or null when they touch none. */
export function removeHighlights(raw: string, spans: SourceSpan[]): string | null {
    const note = readNote(raw);
    const characters = selectedCharacters(note, spans);
    // The mark of a highlight around an inline footnote does not show on it,
    // and its number holds none of the highlights in it.
    const holder = (c: VisibleCharacter) => note.footnotes[inlineNoteAt(note, c)];
    const holders = new Map(characters.map((c) => [c, holder(c)]));
    const touches = (start: number, end: number) =>
        characters.some(
            (c) =>
                c.start < end &&
                c.end > start &&
                !(start < (holders.get(c)?.start ?? start)) &&
                !(c.char === FOOTNOTE_MARK && c.start < start)
        );
    const cuts = parseHighlights(raw)
        .highlights.filter((h) => touches(h.start, h.end))
        .flatMap((h) => [
            [h.openTagStart, h.openTagEnd],
            [h.closeTagStart, h.closeTagEnd],
        ]);
    const seen = new Set<number>();
    for (const { line } of unitsOf(raw, note, characters)) {
        for (const mark of acrossLines(raw, note, line).marks) {
            if (seen.has(mark.start) || !touches(mark.start, mark.end)) continue;
            seen.add(mark.start);
            cuts.push([mark.start, mark.openEnd], [mark.end - 2, mark.end]);
        }
    }
    if (!cuts.length) return null;
    cuts.sort((a, b) => b[0] - a[0]);
    return cuts.reduce((text, [a, b]) => text.slice(0, a) + text.slice(b), raw);
}
