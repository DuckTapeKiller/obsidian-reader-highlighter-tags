// Which delimiters of a stretch of Markdown pair, read the way Obsidian reads
// them.
//
// Obsidian's Reading view does not follow CommonMark here. It goes from left to
// right and, at each `**`, `*`, `_`, `~~` or `==`, takes the first thing after
// it that can close it, whatever stands between: `2 * 3 * 4` is an italic 3,
// and `==a `b== c`` a highlight that ends inside the code. What opens first
// wins, so code, a link or an escape met before a delimiter keeps it as text.

export interface DelimiterPair {
    char: string;
    /** Half-open character range of the opening delimiter. */
    open: [number, number];
    /** Half-open character range of the closing delimiter. */
    close: [number, number];
}

/** What a stretch cannot tell by itself. */
export interface InlineContext {
    /** Delimiters whose partner is on another line of the same paragraph. */
    paired?: ReadonlySet<number>;
    /** The names the note defines for links: `[name]: address`. */
    references?: ReadonlySet<string>;
}

/** A link, or an HTML element: what opens it, its text, and what closes it. */
export interface Wrapper {
    start: number;
    textStart: number;
    textEnd: number;
    end: number;
}

/** An address written bare, and where the punctuation straight after it ends. */
interface Address {
    start: number;
    end: number;
    tail: number;
}

export interface Scan {
    /** Constructs a highlight must cover whole or not at all. */
    atoms: [number, number][];
    links: Wrapper[];
    /** `<u>` … `</u>` and the like. */
    elements: Wrapper[];
    /** The text of each inline footnote, `^[…]`: read on its own. */
    notes: Wrapper[];
    /** Square brackets that are not a link, as pairs of positions. */
    brackets: [number, number][];
    /** Addresses written bare. They are among the atoms too. */
    addresses: Address[];
}

const ESCAPABLE = /[!-/:-@[-`{-~]/;
const VOID_ELEMENTS = /^(?:area|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
const blank = (char: string | undefined) => char === undefined || /\s/.test(char);

/** A name as links refer to it: case and the run of its spaces do not count. */
export const referenceName = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Where the `(destination "title")` opening at `open` ends, or -1 when it is
 * not one: with a space in it that no title follows, it is text.
 */
export function destinationEnd(text: string, open: number): number {
    const gap = (from: number): number => {
        const space = text.slice(from).match(/^\s*/)?.[0] ?? "";
        return /\n[ \t]*\n/.test(space) ? -1 : from + space.length;
    };
    let k = gap(open + 1);
    if (k < 0) return -1;
    if (text[k] === "<") {
        const own = text.slice(k).match(/^<(?:[^<>\\\n]|\\.)*>/)?.[0];
        if (!own) return -1;
        k += own.length;
    } else {
        for (let depth = 0; k < text.length && !/\s/.test(text[k]); k++) {
            if (text[k] === "\\") k++;
            else if (text[k] === "(") depth++;
            else if (text[k] === ")" && --depth < 0) return k + 1;
        }
    }
    const after = gap(k);
    if (after < 0) return -1;
    if (text[after] === ")") return after + 1;
    if (after === k) return -1;
    const title = text.slice(after).match(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))\s*\)/)?.[0];
    return title && !/\n[ \t]*\n/.test(title) ? after + title.length : -1;
}

/** Where the code span whose backticks open at `at` ends, or -1. */
function codeSpanEnd(text: string, at: number): number {
    const run = text.slice(at).match(/^`+/)?.[0].length ?? 0;
    for (const match of text.slice(at + run).matchAll(/`+|\n[ \t>]*\n/g)) {
        if (match[0][0] !== "`") return -1;
        if (match[0].length === run) return at + run + match.index + run;
    }
    return -1;
}

/**
 * What `text` holds besides delimiters. An address ends where the bold,
 * italic or highlight it stands in does, so with one of those the text is read
 * again once that is known.
 */
export function scan(text: string, context: InlineContext = {}): Scan {
    const limits = new Map<number, number>();
    for (let guard = 0; ; guard++) {
        const scanned = scanOnce(text, context, limits);
        const inside = scanned.addresses.filter(({ start, tail }) => /[*_~=]/.test(text.slice(start, tail)));
        if (!inside.length || guard === 5) return scanned;
        const pairs = emphasisPairs(text, context, scanned);
        let changed = false;
        for (const { start, tail } of inside) {
            for (const { open, close } of pairs) {
                if (open[1] > start || close[0] <= start || close[0] >= tail) continue;
                if ((limits.get(start) ?? tail + 1) <= close[0]) continue;
                limits.set(start, close[0]);
                changed = true;
            }
        }
        if (!changed) return scanned;
    }
}

/**
 * The web addresses written bare that Obsidian turns into links: `https://` or
 * `www.` and a host with a dot in it, up to the next space. Punctuation at the
 * end is not part of one, nor is a bracket that opens outside it. Between
 * square brackets that hold no others an address is plain text.
 */
function bareAddresses(text: string, taken: (k: number) => boolean, limits: Map<number, number>): Address[] {
    const out: Address[] = [];
    const found = [...text.matchAll(/(?:https?:\/\/[A-Za-z0-9-]+|www\.[A-Za-z0-9-]+)(?:\.[A-Za-z0-9-]+)+/g)];
    if (!found.length) return out;

    // Where each square bracket closes, and where links keep their addresses.
    const closing = new Map<number, number>();
    const destinations: [number, number][] = [];
    const stack: number[] = [];
    for (let k = 0; k < text.length; k++) {
        if (taken(k)) continue;
        // Only a blank line ends the text, not one that starts with spaces.
        if (text[k] === "\n" && /^[ \t>]*(?:\n|$)/.test(text.slice(k + 1))) stack.length = 0;
        else if (text[k] === "[") stack.push(k);
        else if (text[k] === "]") {
            const open = stack.pop();
            if (open === undefined) continue;
            closing.set(open, k);
            const end = text[k + 1] === "(" ? destinationEnd(text, k + 1) : -1;
            if (end > 0) {
                destinations.push([k + 1, end - 1]);
                k = end - 1;
            }
        }
    }

    let from = 0;
    for (const match of found) {
        const start = match.index;
        if (start < from || taken(start)) continue;
        const destination = destinations.find(([a, b]) => a < start && start < b);
        const around = [...closing].filter(([a, b]) => a < start && start < b).sort((x, y) => y[0] - x[0])[0];
        const own = around ? text.slice(around[0] + 1, around[1]) : "";
        if (!destination && around && text[around[0] - 1] !== "^" && !own.includes("[")) continue;
        // `\ue010` stands where a highlight's marker was (see inlineMarkdown.ts).
        const limit = Math.min(limits.get(start) ?? text.length, destination?.[1] ?? around?.[1] ?? text.length);
        const tail = start + (text.slice(start, limit).match(/^[^\s<|\ue010]*/)?.[0].length ?? 0);
        let end = tail;
        for (;;) {
            const address = text.slice(start, end);
            const loose = address.match(/(?:[?!.,:;*_~]|&\w+;)+$/)?.[0].length ?? 0;
            const count = (char: string) => address.split(char).length;
            if (loose) end -= loose;
            else if (address.endsWith(")") && count(")") > count("(")) end--;
            else break;
        }
        out.push({ start, end, tail });
        from = tail;
    }
    return out;
}

function scanOnce(text: string, context: InlineContext, limits: Map<number, number>): Scan {
    const n = text.length;
    const taken = new Uint8Array(n);
    const atoms: [number, number][] = [];
    const atom = (from: number, to: number) => {
        taken.fill(1, from, to);
        atoms.push([from, Math.min(to, n)]);
    };

    // Escapes and code spans, left to right: a backslash stops a backtick from
    // opening a code span, and nothing inside a code span is an escape.
    for (let i = 0; i < n; ) {
        if (text[i] === "\\" && i + 1 < n && ESCAPABLE.test(text[i + 1])) {
            atom(i, i + 2);
            i += 2;
        } else if (text[i] === "`") {
            const end = codeSpanEnd(text, i);
            if (end > 0) {
                atom(i, end);
                i = end;
            } else while (text[i] === "`") i++;
        } else i++;
    }

    const mark = (pattern: RegExp, group = 0) => {
        for (const m of text.matchAll(pattern)) {
            const start = m.index + (group ? m[0].indexOf(m[group]) : 0);
            if (!taken[start]) atom(start, start + m[group].length);
        }
    };
    mark(/!?\[\[(?:[^\]\n]|\](?!\]))*\]\]/g); // wikilinks and embeds, up to the first ]]
    mark(/%%[\s\S]*?%%/g); // comments
    mark(/<!--[\s\S]*?-->/g);
    for (const m of text.matchAll(/!\[[^\]\n]*\]\(/g)) {
        const end = taken[m.index] ? -1 : destinationEnd(text, m.index + m[0].length - 1);
        if (end > 0) atom(m.index, end); // images
    }
    mark(/<(?:https?:\/\/|mailto:)[^>\s]+>|<[^\s<>@]+@[^\s<>]+>/g); // addresses in angle brackets

    const elements: Wrapper[] = [];
    const openTags: { name: string; start: number; end: number }[] = [];
    for (const m of text.matchAll(/<(\/?)([A-Za-z][\w-]*)(?:\s[^<>]*)?>/g)) {
        if (taken[m.index]) continue;
        const end = m.index + m[0].length;
        const name = m[2].toLowerCase();
        atom(m.index, end);
        if (VOID_ELEMENTS.test(name) || m[0].endsWith("/>")) continue;
        if (!m[1]) {
            openTags.push({ name, start: m.index, end });
            continue;
        }
        const at = openTags.map((tag) => tag.name).lastIndexOf(name);
        if (at < 0) continue;
        const [tag] = openTags.splice(at);
        elements.push({ start: tag.start, textStart: tag.end, textEnd: m.index, end });
    }

    const addresses = bareAddresses(text, (k) => taken[k] === 1, limits);
    for (const { start, end } of addresses) {
        // Nothing in an address is markup, not even a backslash.
        for (let k = atoms.length - 1; k >= 0; k--) {
            const [a, b] = atoms[k];
            if (a < start || a >= end) continue;
            taken.fill(0, a, b);
            atoms.splice(k, 1);
        }
        atom(start, end);
    }
    for (const m of text.matchAll(/\^?\[\^[^\]\s]+\]/g)) {
        // Footnote references. `^[^1]` would be the start of an inline one.
        if (m[0][0] === "[" && !taken[m.index]) atom(m.index, m.index + m[0].length);
    }
    mark(/\$\$[^$]+\$\$/g); // display math on one line
    // Inline math. As in Obsidian, a closing `$` followed by a digit closes
    // nothing: `US$624,000 or US$6.75` is plain text.
    mark(/\$(?=\S)[^$\n]*\S\$(?!\d)|\$\S\$(?!\d)/g);
    mark(/\s\^[A-Za-z0-9-]+$/g); // block ID

    // Square brackets, paired innermost first: links, inline footnotes, and
    // the ones that are just brackets.
    const links: Wrapper[] = [];
    const notes: Wrapper[] = [];
    const brackets: [number, number][] = [];
    const stack: number[] = [];
    const defined = (name: string) => context.references?.has(referenceName(name)) ?? false;
    for (let k = 0; k < n; k++) {
        if (taken[k]) continue;
        // Only a blank line ends the text, not one that starts with spaces.
        if (text[k] === "\n" && /^[ \t>]*(?:\n|$)/.test(text.slice(k + 1))) stack.length = 0;
        else if (text[k] === "[") stack.push(k);
        if (text[k] !== "]") continue;
        const open = stack.pop();
        if (open === undefined) continue;
        if (text[open - 1] === "^" && !taken[open - 1]) {
            notes.push({ start: open - 1, textStart: open + 1, textEnd: k, end: k + 1 });
            continue;
        }
        // Straight after square brackets, a footnote's reference is just text.
        const note = text[k + 1] === "[" && text[k + 2] === "^" ? atoms.findIndex(([a]) => a === k + 1) : -1;
        if (note >= 0) {
            const [[a, b]] = atoms.splice(note, 1);
            brackets.push([open, k], [a, b - 1]);
            k = b - 1;
            continue;
        }
        const link = (end: number) => {
            links.push({ start: open, textStart: open + 1, textEnd: k, end });
            taken.fill(1, k, end);
            atoms.push([k, end]);
        };
        const end = text[k + 1] === "(" ? destinationEnd(text, k + 1) : -1;
        const reference = text.slice(k + 1).match(/^\[([^\]\n]*)\]/);
        if (end > 0) link(end);
        else if (reference?.[1] && defined(reference[1])) link(k + 1 + reference[0].length);
        // The text of these is the name itself: a marker inside would change it.
        else if (defined(text.slice(open + 1, k))) atom(open, k + 1 + (reference && !reference[1] ? 2 : 0));
        else brackets.push([open, k]);
    }

    // Tags. One is read after a space, and straight after whatever is not text:
    // a link, code, another tag, or the delimiter of `**#tag**`.
    const readsTag = (at: number) => {
        const before = text.slice(Math.max(0, at - 4), at);
        if (!before || /\s$/.test(before) || taken[at - 1]) return true;
        if ([...links, ...notes].some((own) => own.textStart === at)) return true;
        if (/==\p{Extended_Pictographic}$/u.test(before)) return true;
        const delimiter = before.match(/(?:\*\*|==|~~|\*|_)$/)?.[0];
        return (
            !!delimiter && (text.includes(delimiter, at) || text.slice(0, at - delimiter.length).includes(delimiter))
        );
    };
    for (const m of text.matchAll(/#[\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*/gu)) {
        if (!taken[m.index] && readsTag(m.index)) atom(m.index, m.index + m[0].length);
    }

    return { atoms, links, elements, notes, brackets, addresses };
}

/**
 * Whether a footnote's reference written at `at` needs a space before it:
 * straight after a bare address it would be part of it, and after square
 * brackets it would show as text.
 */
export function needsSpaceBefore(text: string, at: number, context: InlineContext = {}): boolean {
    const { addresses, brackets, links } = scan(text, context);
    if (addresses.some(({ start, tail }) => start < at && at <= tail)) return true;
    // One between square brackets becomes a link with a reference beside it.
    if (/(?:https?:\/\/|www\.)[^\s<>|()[\]`]*$/.test(text.slice(0, at))) return true;
    if (brackets.some(([, close]) => close + 1 === at)) return true;
    // `[name]`, a link by its name alone.
    const name = text.slice(0, at).match(/\[([^[\]\n]+)\]$/);
    return !!name && !links.some(({ end }) => end === at) && !!context.references?.has(referenceName(name[1]));
}

/** Where the delimiter `char` × `size` opening at `at` closes before `end`, or -1. */
function closerOf(text: string, char: string, size: number, at: number, end: number): number {
    const from = at + size;
    if (char === "=" || char === "~") {
        if (from >= end || blank(text[from]) || text.startsWith(char + char, from)) return -1;
        for (let k = from + 1; k + 1 < end; k++) {
            if (text[k] === char && text[k + 1] === char && !blank(text[k - 1])) return k;
        }
        return -1;
    }
    if (size === 2) {
        for (let k = from; k + 1 < end; k++) {
            if (text[k] === char && text[k + 1] === char && (k + 2 >= end || text[k + 2] !== char)) {
                return text.slice(from, k).trim() ? k : -1;
            }
            if (text[k] === "\\") k++;
        }
        return -1;
    }
    for (let k = from; k < end; k++) {
        if (text[k] === char) {
            if (k + 1 < end && text[k + 1] === char) {
                // Two in a row close nothing, and a third after them ends the
                // search.
                k++;
                if (k + 1 < end && text[k + 1] === char && text[k + 2] !== char) return -1;
                continue;
            }
            if (!text.slice(from, k).trim()) return -1;
            if (char === "_" && k + 1 < end && /[\p{L}\p{N}]/u.test(text[k + 1])) continue;
            return k;
        }
        if (text[k] === "\\") k++;
    }
    return -1;
}

/**
 * The delimiter pairs rendered as bold, italic, strikethrough or highlight in
 * `text`, in the order they close.
 */
export function emphasisPairs(
    text: string,
    context: InlineContext = {},
    scanned: Scan = scan(text, context)
): DelimiterPair[] {
    const pairs: DelimiterPair[] = [];
    const jumps = new Map<number, number>();
    for (const [a, b] of scanned.atoms) jumps.set(a, Math.max(b, jumps.get(a) ?? 0));
    const wrappers = new Map<number, Wrapper>();
    for (const wrapper of [...scanned.links, ...scanned.notes]) wrappers.set(wrapper.start, wrapper);

    const read = (start: number, end: number): void => {
        for (let i = start; i < end; ) {
            const wrapper = wrappers.get(i);
            if (wrapper && wrapper.end <= end) {
                read(wrapper.textStart, wrapper.textEnd);
                i = wrapper.end;
                continue;
            }
            const jump = jumps.get(i);
            if (jump !== undefined && jump <= end) {
                i = jump;
                continue;
            }
            const char = text[i];
            let step = 1;
            if ("*_~=".includes(char) && !context.paired?.has(i)) {
                for (const size of char === "=" || char === "~" ? [2] : [2, 1]) {
                    if (size === 2 && (text[i + 1] !== char || i + 2 > end)) continue;
                    const close = closerOf(text, char, size, i, end);
                    if (close < 0 || context.paired?.has(close)) continue;
                    pairs.push({ char, open: [i, i + size], close: [close, close + size] });
                    read(i + size, close);
                    step = close + size - i;
                    break;
                }
            }
            i += step;
        }
    };
    read(0, text.length);
    return pairs.sort((x, y) => x.close[0] - y.close[0]);
}
