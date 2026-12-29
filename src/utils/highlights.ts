import { needsSpaceBefore } from "./inlineParser";
import { readNote } from "./visibleSource";
import {
    highlightMarkerPairs,
    literalCharacters,
    nearestHighlightColor,
    stripHighlightMarkers,
    wrapHighlight,
    type HighlightColor,
} from "./colors";

export type HighlightType = "markdown" | "html";
export type FootnotePlacement = "after" | "inside";

export interface Highlight {
    id: string;
    text: string;
    line: number;
    type: HighlightType;
    /**
     * The native colour, or null for the theme's default. An HTML highlight
     * left by an older version reports the native colour nearest its own.
     */
    color: HighlightColor | null;
    start: number;
    end: number;
    innerStart: number;
    innerEnd: number;
    openTagStart: number;
    openTagEnd: number;
    closeTagStart: number;
    closeTagEnd: number;
    openTag?: string;
    tagsText: string;
    tagsStart: number | null;
    tagsEnd: number | null;
    footnoteId: string | null;
    footnoteStart: number | null;
    footnoteEnd: number | null;
    footnotePlacement: FootnotePlacement | null;
    annotation: string;
    /** Every footnote referenced in the highlight or straight after it, in order. */
    footnoteRefs: FootnoteRef[];
    /** Which of the note's highlights with this same text it is, of how many. */
    repeat: { index: number; count: number };
}

/** A `[^id]` in the text, as opposed to the `[^id]:` that opens a definition. */
export interface FootnoteRef {
    id: string;
    line: number;
    start: number;
    end: number;
}

export interface Footnote {
    id: string;
    /** The whole text, without the indentation of the lines after the first. */
    text: string;
    line: number;
    start: number;
    end: number;
}

export interface ParsedHighlights {
    highlights: Highlight[];
    footnotes: Map<string, Footnote>;
}

interface StyleAttr {
    quote: string;
    value: string;
    index: number;
    length: number;
}

interface TagsRange {
    tagsText: string;
    tagsStart: number | null;
    tagsEnd: number | null;
}

interface FootnoteInfo {
    id: string;
    start: number;
    end: number;
    placement: FootnotePlacement;
}

interface Deletion {
    start: number;
    end: number;
}

function detectNewline(raw: string): string {
    return raw.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Which lines sit inside a fenced code block, fences included. A fence opened
 * with backticks only closes on backticks, and at least as many of them.
 */
function fencedLines(lines: string[]): boolean[] {
    const result: boolean[] = [];
    let fence: string | null = null;
    for (const line of lines) {
        const marker = line.match(/^[ \t]{0,3}(?:>[ \t]?)*(`{3,}|~{3,})/)?.[1] ?? null;
        if (fence === null) {
            if (marker) fence = marker;
            result.push(fence !== null);
        } else {
            result.push(true);
            if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
        }
    }
    return result;
}

function extractStyleAttribute(openTag: string): StyleAttr | null {
    const styleMatch = openTag.match(/\sstyle=(["'])([\s\S]*?)\1/i);
    if (!styleMatch) return null;
    return {
        quote: styleMatch[1],
        value: styleMatch[2],
        index: styleMatch.index ?? -1,
        length: styleMatch[0].length,
    };
}

function extractBackgroundFromStyle(styleValue: string | null | undefined): string | null {
    if (!styleValue) return null;
    const parts = styleValue
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean);
    for (const part of parts) {
        const colon = part.indexOf(":");
        if (colon === -1) continue;
        const key = part.slice(0, colon).trim().toLowerCase();
        const value = part.slice(colon + 1).trim();
        if (key === "background" || key === "background-color") {
            return value || null;
        }
    }
    return null;
}

function normalizeTagsText(tagsText: string): string {
    const tokens = String(tagsText || "")
        .split(/\s+/)
        .map((token) => token.trim())
        .filter(Boolean);
    const cleaned = tokens
        .map((token) => token.replace(/^#/, ""))
        .filter(Boolean)
        .map((token) => `#${token}`);
    return cleaned.join(" ");
}

interface SourceLine {
    text: string;
    start: number;
    end: number;
}

/** The lines of `raw` with their offsets, whichever line ending each one has. */
function sourceLines(raw: string): SourceLine[] {
    const lines: SourceLine[] = [];
    let start = 0;
    for (const match of raw.matchAll(/\r?\n/g)) {
        lines.push({ text: raw.slice(start, match.index), start, end: match.index });
        start = match.index + match[0].length;
    }
    lines.push({ text: raw.slice(start), start, end: raw.length });
    return lines;
}

const FOOTNOTE_DEFINITION = /^ {0,3}\[\^([^\]\s]+)\]:[ \t]*(.*)$/;
const FOOTNOTE_INDENT = /^(?: {4}|\t)/;

/** A line that opens a block of its own, so it cannot carry on a footnote. */
const BLOCK_START =
    /^ {0,3}(?:#{1,6}(?:\s|$)|>|[-*+]\s|\d{1,9}[.)]\s|`{3,}|~{3,}|\[\^[^\]\s]+\]:|\||\$\$|%%|([-*_])[ \t]*(?:\1[ \t]*){2,}$)/;

/**
 * The last line of the footnote defined on line `first`, read as Obsidian reads
 * it: the lines straight below belong to it unless they open a block of their
 * own, and after a blank line only those indented by a tab or four spaces do.
 */
function lastFootnoteLine(lines: SourceLine[], first: number): number {
    let last = first;
    for (let i = first + 1; i < lines.length; i++) {
        const text = lines[i].text;
        if (!text.trim()) continue;
        const indented = FOOTNOTE_INDENT.test(text);
        if (!indented && (i !== last + 1 || BLOCK_START.test(text))) break;
        last = i;
    }
    return last;
}

/**
 * The footnotes a note defines. Of two definitions with the same id Obsidian
 * shows the last, and so does this.
 */
export function parseFootnotes(raw: string): Map<string, Footnote> {
    const lines = sourceLines(raw);
    const inFence = fencedLines(lines.map((line) => line.text));
    const results = new Map<string, Footnote>();

    for (let i = 0; i < lines.length; i++) {
        const match = inFence[i] ? null : lines[i].text.match(FOOTNOTE_DEFINITION);
        if (!match) continue;
        const last = lastFootnoteLine(lines, i);
        const rest = lines
            .slice(i + 1, last + 1)
            .map(({ text }) => (FOOTNOTE_INDENT.test(text) ? text.replace(FOOTNOTE_INDENT, "") : text.trimStart()));
        results.set(match[1], {
            id: match[1],
            text: [match[2], ...rest].join("\n").trim(),
            line: i,
            start: lines[i].start,
            end: lines[last].end,
        });
        i = last;
    }

    return results;
}

/**
 * Every reference to a footnote in the note, in order. Code holds none, and the
 * token opening a definition is not one; `word[^1]: more` in a sentence is.
 */
export function parseFootnoteRefs(raw: string): FootnoteRef[] {
    const lines = sourceLines(raw);
    const inFence = fencedLines(lines.map((line) => line.text));
    const refs: FootnoteRef[] = [];
    lines.forEach(({ text, start }, line) => {
        if (inFence[line] || !text.includes("[^")) return;
        const literal = literalCharacters(text);
        const definition = text.match(/^(?:[ \t]|>)*\[\^[^\]\s]+\]:/);
        for (const match of text.matchAll(/\[\^([^\]\s]+)\]/g)) {
            if (literal[match.index]) continue;
            if (definition && match.index < definition[0].length) continue;
            const from = start + match.index;
            refs.push({ id: match[1], line, start: from, end: from + match[0].length });
        }
    });
    return refs;
}

/** `text` without its footnote references, for showing it on its own. */
function withoutFootnoteRefs(text: string): string {
    const stripped = text.replace(/\[\^[^\]\s]+\]/g, "").trim();
    return stripped || text.trim();
}

/** The footnotes referenced inside a highlight, or in an unbroken run after it. */
function refsOfHighlight(refs: FootnoteRef[], innerStart: number, end: number): FootnoteRef[] {
    let reach = end;
    return refs.filter((ref) => {
        if (ref.start < innerStart || ref.start > reach) return false;
        if (ref.start === reach) reach = ref.end;
        return true;
    });
}

export function parseHighlights(raw: string): ParsedHighlights {
    const footnotes = parseFootnotes(raw);
    const highlights: Highlight[] = [];
    const refsByLine = new Map<number, FootnoteRef[]>();
    for (const ref of parseFootnoteRefs(raw)) {
        const onLine = refsByLine.get(ref.line);
        if (onLine) onLine.push(ref);
        else refsByLine.set(ref.line, [ref]);
    }

    const lines = sourceLines(raw);
    const inFence = fencedLines(lines.map((line) => line.text));

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const { text: line, start: lineOffset } = lines[lineIdx];
        const lineRefs = refsByLine.get(lineIdx) ?? [];

        // `==` inside a code block is code (`a == b`), not a highlight.
        if (inFence[lineIdx]) continue;

        const htmlPattern = /<mark\b[^>]*>(.*?)<\/mark>/gi;

        // Only what Obsidian renders as a highlight: not the `==` of a
        // comparison, nor any inside a code span.
        for (const pair of highlightMarkerPairs(line)) {
            const start = lineOffset + pair.open;
            const end = lineOffset + pair.close + 2;
            // A colour emoji straight after the opening marker belongs to the
            // marker: Obsidian reads it as the colour and never shows it.
            const innerText = line.slice(pair.openEnd, pair.close);
            const innerStart = lineOffset + pair.openEnd;
            const innerEnd = end - 2;

            const { tagsText, tagsStart, tagsEnd } = extractLeadingTagsRange(line, lineOffset, pair.open);
            const footnote = detectFootnoteForHighlight({
                line,
                lineOffset,
                wrapperEndInLine: pair.close + 2,
                innerText,
                innerStart,
            });

            highlights.push({
                id: "",
                text: withoutFootnoteRefs(innerText),
                line: lineIdx,
                type: "markdown",
                color: pair.color,
                start,
                end,
                innerStart,
                innerEnd,
                openTagStart: start,
                openTagEnd: innerStart,
                closeTagStart: innerEnd,
                closeTagEnd: end,
                tagsText,
                tagsStart,
                tagsEnd,
                footnoteId: footnote?.id ?? null,
                footnoteStart: footnote?.start ?? null,
                footnoteEnd: footnote?.end ?? null,
                footnotePlacement: footnote?.placement ?? null,
                annotation: footnote?.id ? (footnotes.get(footnote.id)?.text ?? "") : "",
                footnoteRefs: refsOfHighlight(lineRefs, innerStart, end),
                repeat: { index: 0, count: 1 },
            });
        }

        let match: RegExpExecArray | null;
        while ((match = htmlPattern.exec(line)) !== null) {
            const start = lineOffset + match.index;
            const end = start + match[0].length;

            const full = match[0];
            const openTagMatch = full.match(/^<mark\b[^>]*>/i);
            const openTag = openTagMatch ? openTagMatch[0] : "<mark>";
            const openTagEndInMatch = openTag.length;
            const closeTagLength = "</mark>".length;

            const openTagStart = start;
            const openTagEnd = start + openTagEndInMatch;
            const innerStart = openTagEnd;
            const innerEnd = end - closeTagLength;

            const styleAttr = extractStyleAttribute(openTag);
            const color = nearestHighlightColor(styleAttr ? extractBackgroundFromStyle(styleAttr.value) : null);

            const { tagsText, tagsStart, tagsEnd } = extractLeadingTagsRange(line, lineOffset, match.index);
            const footnote = detectFootnoteForHighlight({
                line,
                lineOffset,
                wrapperEndInLine: match.index + match[0].length,
                innerText: match[1],
                innerStart,
            });

            highlights.push({
                id: "",
                text: withoutFootnoteRefs(match[1] ?? ""),
                line: lineIdx,
                type: "html",
                color,
                start,
                end,
                innerStart,
                innerEnd,
                openTagStart,
                openTagEnd,
                closeTagStart: innerEnd,
                closeTagEnd: end,
                openTag,
                tagsText,
                tagsStart,
                tagsEnd,
                footnoteId: footnote?.id ?? null,
                footnoteStart: footnote?.start ?? null,
                footnoteEnd: footnote?.end ?? null,
                footnotePlacement: footnote?.placement ?? null,
                annotation: footnote?.id ? (footnotes.get(footnote.id)?.text ?? "") : "",
                footnoteRefs: refsOfHighlight(lineRefs, innerStart, end),
                repeat: { index: 0, count: 1 },
            });
        }
    }

    highlights.sort((a, b) => a.start - b.start);
    // Ids count by position within the line, not by syntax, so converting an
    // HTML highlight to a native one leaves every id on the line unchanged.
    const perLine = new Map<number, number>();
    const repeats = new Map<string, number>();
    for (const highlight of highlights) {
        const index = repeats.get(highlight.text) ?? 0;
        highlight.repeat.index = index;
        repeats.set(highlight.text, index + 1);
        const n = perLine.get(highlight.line) ?? 0;
        highlight.id = `${highlight.line}:${n}`;
        perLine.set(highlight.line, n + 1);
    }
    for (const highlight of highlights) highlight.repeat.count = repeats.get(highlight.text) ?? 1;
    return { highlights, footnotes };
}

function extractLeadingTagsRange(line: string, lineOffset: number, wrapperStartInLine: number): TagsRange {
    if (wrapperStartInLine <= 0) return { tagsText: "", tagsStart: null, tagsEnd: null };
    const before = line.slice(0, wrapperStartInLine);

    const tagsRegex = /(?:^|\s)(#[^\s#]+(?:\s+#[^\s#]+)*)\s*$/u;
    const match = tagsRegex.exec(before);
    if (!match) return { tagsText: "", tagsStart: null, tagsEnd: null };

    const fullMatch = match[0];
    const group = match[1];
    if (!group) return { tagsText: "", tagsStart: null, tagsEnd: null };

    const groupOffsetInFull = fullMatch.lastIndexOf(group);
    if (groupOffsetInFull < 0) return { tagsText: "", tagsStart: null, tagsEnd: null };

    const groupStartInBefore = (match.index ?? 0) + groupOffsetInFull;
    const groupEndInBefore = groupStartInBefore + group.length;

    const trailingWhitespace = before.slice(groupEndInBefore);
    const endsWithSpace = /\s/.test(trailingWhitespace.slice(-1) || "");
    const tagsEndInLine = endsWithSpace ? before.length : groupEndInBefore;

    return {
        tagsText: group.trim(),
        tagsStart: lineOffset + groupStartInBefore,
        tagsEnd: lineOffset + tagsEndInLine,
    };
}

function detectFootnoteForHighlight({
    line,
    lineOffset,
    wrapperEndInLine,
    innerText,
    innerStart,
}: {
    line: string;
    lineOffset: number;
    wrapperEndInLine: number;
    innerText: string;
    innerStart: number;
}): FootnoteInfo | null {
    const after = line.slice(wrapperEndInLine);
    const afterMatch = after.match(/^\[\^([^\]]+)\]/);
    if (afterMatch) {
        return {
            id: afterMatch[1],
            start: lineOffset + wrapperEndInLine,
            end: lineOffset + wrapperEndInLine + afterMatch[0].length,
            placement: "after",
        };
    }

    const innerMatch = String(innerText ?? "").match(/\[\^([^\]]+)\]\s*$/);
    if (!innerMatch) return null;

    const id = innerMatch[1];
    const needle = `[^${id}]`;
    const idx = String(innerText ?? "").lastIndexOf(needle);
    if (idx === -1) return null;

    return {
        id,
        start: innerStart + idx,
        end: innerStart + idx + needle.length,
        placement: "inside",
    };
}

export function findHighlightById(parsed: ParsedHighlights, id: string): Highlight | null {
    return parsed.highlights.find((h) => h.id === id) || null;
}

/**
 * The highlight `known` was, in a note that may have changed since. An id is a
 * line and a position, so after an edit above it names another highlight, and
 * the text has to match too. Of several with that text it is the same one in
 * order; if there are more or fewer of them now, the one with the same id, or
 * else the nearest.
 */
export function locateHighlight(parsed: ParsedHighlights, known: Highlight): Highlight | null {
    const same = parsed.highlights.filter((h) => h.text === known.text);
    if (same.length === known.repeat.count) return same[known.repeat.index] ?? null;
    const distance = (h: Highlight) => Math.abs(h.line - known.line);
    return (
        same.find((h) => h.id === known.id) ??
        same.reduce<Highlight | null>((best, h) => (best && distance(best) <= distance(h) ? best : h), null)
    );
}

export function removeHighlightFromRaw(raw: string, highlight: Highlight | null): string {
    if (!highlight) return raw;
    const before = raw.slice(0, highlight.openTagStart);
    const inner = raw.slice(highlight.innerStart, highlight.innerEnd);
    const after = raw.slice(highlight.closeTagEnd);
    return before + inner + after;
}

/** `a`, `a and b`, `a, b and c`. */
export function joinWords(words: string[]): string {
    return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** What a highlight has besides its text: `tags`, `annotation`, both or neither. */
export function extrasOf(highlight: Highlight): string[] {
    return [highlight.tagsText ? "tags" : "", highlight.footnoteId ? "annotation" : ""].filter(Boolean);
}

/**
 * Remove a highlight with the tags before it and its annotation, leaving its
 * text. Other footnotes in it stay, and so does the annotation's own when
 * something else refers to it.
 */
export function removeHighlightAndExtrasFromRaw(raw: string, highlight: Highlight | null): string {
    if (!highlight) return raw;
    const id = highlight.footnoteId;
    const updated = applyDeletions(raw, [
        { start: highlight.tagsStart ?? 0, end: highlight.tagsEnd ?? 0 },
        { start: highlight.openTagStart, end: highlight.innerStart },
        { start: highlight.innerEnd, end: highlight.closeTagEnd },
        ...highlight.footnoteRefs.filter((ref) => ref.id === id),
    ]);
    if (!id || parseFootnoteRefs(updated).some((ref) => ref.id === id)) return updated;
    const def = parseFootnotes(updated).get(id);
    return def ? removeDefinition(updated, def) : updated;
}

export function updateHighlightTagsInRaw(raw: string, highlight: Highlight | null, newTagsText: string): string {
    if (!highlight) return raw;
    const normalized = normalizeTagsText(newTagsText);
    const replacement = normalized ? `${normalized} ` : "";

    if (highlight.tagsStart !== null && highlight.tagsEnd !== null) {
        return raw.slice(0, highlight.tagsStart) + replacement + raw.slice(highlight.tagsEnd);
    }

    // No existing tags: insert before wrapper start.
    if (!replacement) return raw;
    return raw.slice(0, highlight.openTagStart) + replacement + raw.slice(highlight.openTagStart);
}

/**
 * Give a highlight a native colour, or none for the theme's default.
 *
 * An HTML highlight left by an older version becomes a native one: the plugin
 * no longer writes HTML into notes.
 */
export function updateHighlightColorInRaw(
    raw: string,
    highlight: Highlight | null,
    newColor: HighlightColor | null
): string {
    if (!highlight) return raw;
    // Markers nested inside would end up inside the new pair, so drop them.
    const inner = stripHighlightMarkers(
        raw.slice(highlight.innerStart, highlight.innerEnd).replace(/<mark\b[^>]*>|<\/mark>/gi, "")
    );
    return raw.slice(0, highlight.openTagStart) + wrapHighlight(inner, newColor) + raw.slice(highlight.closeTagEnd);
}

/** Highlights that do not sit inside another one, so each can be rewritten whole. */
function outermost(highlights: Highlight[]): Highlight[] {
    return highlights.filter(
        (h) =>
            !highlights.some(
                (other) => other !== h && other.openTagStart <= h.openTagStart && other.closeTagEnd >= h.closeTagEnd
            )
    );
}

function nextNumericFootnoteId(raw: string): string {
    const pattern = /\[\^(\d+)\]/g;
    let maxNumber = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(raw)) !== null) {
        const num = parseInt(match[1]);
        if (num > maxNumber) maxNumber = num;
    }
    return String(maxNumber + 1);
}

/**
 * A footnote definition. Lines after the first are indented, which keeps a
 * blank line, a list or a quote in the footnote instead of in the note's text.
 */
function footnoteDefinition(id: string, text: string, newline: string): string {
    const [first, ...rest] = text.trim().split(/\r?\n/);
    return [`[^${id}]: ${first}`, ...rest.map((line) => (line.trim() ? `    ${line}` : ""))].join(newline);
}

/** Delete a definition, and the blank line it leaves behind. */
function removeDefinition(raw: string, def: Footnote): string {
    const newline = detectNewline(raw);
    let start = def.start;
    let end = def.end;
    const lineBreak = raw.slice(end).match(/^\r?\n/)?.[0] ?? "";
    end += lineBreak.length;
    const rest = raw.slice(end);
    // Only when nothing follows straight below. A definition there needs the
    // blank line: against a paragraph Obsidian reads it as part of the text.
    if ((!rest || /^\r?\n/.test(rest)) && raw.slice(0, start).endsWith(newline + newline)) {
        start -= newline.length;
    }
    return raw.slice(0, start) + rest;
}

/** Add a footnote holding `text`, referenced at `offset`. */
export function addFootnoteToRaw(raw: string, offset: number, text: string): string {
    const newline = detectNewline(raw);
    const id = nextNumericFootnoteId(raw);
    const from = raw.lastIndexOf("\n", offset - 1) + 1;
    const to = raw.indexOf("\n", offset);
    const line = raw.slice(from, to < 0 ? raw.length : to);
    const space = needsSpaceBefore(line, offset - from, { references: readNote(raw).references }) ? " " : "";
    const withRef = `${raw.slice(0, offset)}${space}[^${id}]${raw.slice(offset)}`;
    return `${withRef.trimEnd()}${newline}${newline}${footnoteDefinition(id, text, newline)}${newline}`;
}

/** Replace a footnote's text; with none, remove it and its references. */
export function updateFootnoteInRaw(raw: string, footnoteId: string, newText: string): string {
    const text = newText.trim();
    if (!text) return removeFootnoteFromRaw(raw, footnoteId).raw;
    const newline = detectNewline(raw);
    const def = parseFootnotes(raw).get(footnoteId);
    const definition = footnoteDefinition(footnoteId, text, newline);
    if (!def) return `${raw.trimEnd()}${newline}${newline}${definition}${newline}`;
    if (def.text === text) return raw;
    return raw.slice(0, def.start) + definition + raw.slice(def.end);
}

/**
 * Set the annotation of a highlight. `footnoteId` picks which when it has
 * several. With no text the highlight loses its reference, and the footnote
 * goes too unless something else still refers to it.
 */
export function updateHighlightAnnotationInRaw(
    raw: string,
    highlight: Highlight | null,
    newAnnotationText: string,
    footnoteId: string | null = highlight?.footnoteId ?? null
): string {
    if (!highlight) return raw;
    const annotation = String(newAnnotationText ?? "").trim();

    if (annotation) {
        // A new reference goes inside the highlight, at its end.
        if (!footnoteId) return addFootnoteToRaw(raw, highlight.innerEnd, annotation);
        return updateFootnoteInRaw(raw, footnoteId, annotation);
    }

    if (!footnoteId) return raw;
    const updated = applyDeletions(
        raw,
        highlight.footnoteRefs.filter((ref) => ref.id === footnoteId)
    );
    if (parseFootnoteRefs(updated).some((ref) => ref.id === footnoteId)) return updated;
    const def = parseFootnotes(updated).get(footnoteId);
    return def ? removeDefinition(updated, def) : updated;
}

/**
 * The highlight whose whole text lies in `start`–`end`, if it already has an
 * annotation: annotating that selection means editing it, not adding another.
 */
export function annotatedHighlightAt(raw: string, start: number, end: number): Highlight | null {
    const blank = (from: number, to: number) => !/[\p{L}\p{N}]/u.test(raw.slice(from, to));
    return (
        parseHighlights(raw).highlights.find((h) => {
            if (!h.footnoteId) return false;
            const contentEnd = h.footnotePlacement === "inside" ? h.footnoteStart : h.innerEnd;
            const reach = Math.max(h.closeTagEnd, h.footnoteEnd ?? 0);
            return (
                start >= h.openTagStart &&
                end <= reach &&
                start < contentEnd &&
                blank(h.innerStart, start) &&
                blank(end, contentEnd)
            );
        }) ?? null
    );
}

/**
 * Remove a footnote-style annotation entirely: every inline reference `[^id]`
 * in the body plus its `[^id]: ...` definition. This is the counterpart to
 * removing a highlight, but for standalone annotations that are not attached to
 * a `==`/`<mark>` wrapper (those created via "Add annotation to selection").
 */
export function removeFootnoteFromRaw(raw: string, footnoteId: string): { raw: string; changed: boolean } {
    const source = String(raw ?? "");
    const id = String(footnoteId ?? "").trim();
    if (!id) return { raw: source, changed: false };

    let updated = applyDeletions(
        source,
        parseFootnoteRefs(source).filter((ref) => ref.id === id)
    );
    const def = parseFootnotes(updated).get(id);
    if (def) updated = removeDefinition(updated, def);
    return { raw: updated, changed: updated !== source };
}

/**
 * Remove every footnote annotation in the note (references + definitions).
 * Returns the rewritten raw text and how many distinct footnotes were removed.
 */
export function removeAllFootnotesFromRaw(raw: string): { raw: string; removedCount: number } {
    let updated = String(raw ?? "");
    const ids = [...parseFootnotes(updated).keys()];
    let removedCount = 0;

    for (const id of ids) {
        const result = removeFootnoteFromRaw(updated, id);
        if (result.changed) {
            removedCount++;
            updated = result.raw;
        }
    }

    return { raw: updated, removedCount };
}

function applyDeletions(raw: string, deletions: Deletion[]): string {
    const ranges = (deletions || [])
        .filter((r) => r && Number.isInteger(r.start) && Number.isInteger(r.end) && r.end > r.start)
        .sort((a, b) => b.start - a.start);

    let updated = raw;
    for (const range of ranges) {
        updated = updated.slice(0, range.start) + updated.slice(range.end);
    }
    return updated;
}

export function mergeAdjacentHighlightsInRaw(raw: string): { raw: string; mergedCount: number } {
    let updated = String(raw ?? "");
    let mergedCount = 0;
    let passes = 0;

    while (passes < 250) {
        passes++;
        const parsed = parseHighlights(updated);
        const highlights = parsed.highlights;
        const deletions: Deletion[] = [];
        let mergedThisPass = 0;

        for (let i = 0; i < highlights.length - 1; i++) {
            const a = highlights[i];
            const b = highlights[i + 1];

            if (a.line !== b.line) continue;
            if (a.type !== b.type) continue;
            if ((a.tagsText || "").trim() || (b.tagsText || "").trim()) continue;
            if (a.footnoteId || b.footnoteId) continue;

            const between = updated.slice(a.closeTagEnd, b.openTagStart);
            if (!/^\s*$/.test(between)) continue;

            // Joining two highlights keeps the first one's opening marker, so
            // they must look the same: same colour, and for HTML the same tag.
            if (a.color !== b.color) continue;
            if (a.type === "html") {
                const aOpen = updated.slice(a.openTagStart, a.openTagEnd);
                const bOpen = updated.slice(b.openTagStart, b.openTagEnd);
                if (aOpen !== bOpen) continue;
            }

            deletions.push({ start: a.closeTagStart, end: a.closeTagEnd });
            deletions.push({ start: b.openTagStart, end: b.openTagEnd });
            mergedThisPass++;
            i++; // skip b - it is merged into a
        }

        if (mergedThisPass === 0) break;
        updated = applyDeletions(updated, deletions);
        mergedCount += mergedThisPass;
    }

    return { raw: updated, mergedCount };
}

/** Which highlights a recolour applies to. */
export type RecolorSource = "any" | "default" | HighlightColor;

/**
 * Recolour every highlight in the note whose colour is `from`. HTML highlights
 * count by their nearest native colour and come out native.
 */
export function recolorHighlightsInRaw(
    raw: string,
    { from = "any", to = null }: { from?: RecolorSource; to?: HighlightColor | null } = {}
): { raw: string; changedCount: number } {
    let updated = String(raw ?? "");
    const candidates = outermost(parseHighlights(updated).highlights)
        .filter((h) => from === "any" || (from === "default" ? h.color === null : h.color === from))
        .sort((a, b) => b.openTagStart - a.openTagStart);

    let changedCount = 0;
    for (const highlight of candidates) {
        const before = updated;
        updated = updateHighlightColorInRaw(updated, highlight, to);
        if (updated !== before) changedCount++;
    }

    return { raw: updated, changedCount };
}

/**
 * Turn the HTML highlights older versions wrote, `<mark style="background:
 * …">` and background-coloured `<span>`s, into native `==` highlights in the
 * nearest native colour. Code blocks are left alone.
 */
export function convertHtmlHighlightsInRaw(raw: string): { raw: string; changedCount: number } {
    const source = String(raw ?? "");
    const newline = detectNewline(source);
    const lines = source.split(/\r?\n/);
    const inFence = fencedLines(lines);
    let changedCount = 0;

    const converted = lines.map((line, index) => {
        if (inFence[index]) return line;
        return line
            .replace(/<mark\b([^>]*)>(.*?)<\/mark>/gi, (_full, attrs: string, inner: string) => {
                changedCount++;
                const style = extractStyleAttribute(` ${attrs}`);
                const color = nearestHighlightColor(style ? extractBackgroundFromStyle(style.value) : null);
                return wrapHighlight(stripHighlightMarkers(inner), color);
            })
            .replace(/<span\b([^>]*)>(.*?)<\/span>/gi, (full: string, attrs: string, inner: string) => {
                const style = extractStyleAttribute(` ${attrs}`);
                const background = style ? extractBackgroundFromStyle(style.value) : null;
                if (!background) return full;
                changedCount++;
                return wrapHighlight(stripHighlightMarkers(inner), nearestHighlightColor(background));
            });
    });

    return { raw: converted.join(newline), changedCount };
}

/**
 * Remove every highlight in the note, keeping its text. Works from the parsed
 * highlights rather than a blanket `==` replace, so code (`a == b`) and lone
 * markers are left as they are.
 */
export function removeAllHighlightsFromRaw(raw: string): { raw: string; removedCount: number } {
    const source = String(raw ?? "");
    const highlights = parseHighlights(source).highlights;
    // Every marker is deleted in one pass, so a highlight nested in another
    // cannot be thrown off by offsets that shifted under it.
    const deletions = highlights.flatMap((h) => [
        { start: h.openTagStart, end: h.openTagEnd },
        { start: h.closeTagStart, end: h.closeTagEnd },
    ]);
    return { raw: applyDeletions(source, deletions), removedCount: highlights.length };
}
