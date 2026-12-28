import { ItemView, MarkdownView, Menu, MenuItem, Platform, WorkspaceLeaf, TFile, TAbstractFile } from "obsidian";
import type ReadingHighlighterPlugin from "../main";
import { getHighlightsFromContent } from "../utils/export";
import type { Highlight } from "../utils/highlights";
import {
    parseFootnoteRefs,
    parseFootnotes,
    parseHighlights,
    locateHighlight,
    removeHighlightFromRaw,
} from "../utils/highlights";
import type { HighlightWithFile } from "../utils/canvas";
import { markOfHighlight, stripMarkdown } from "../utils/renderedHighlights";
import { BulkRecolorModal } from "../modals/BulkRecolorModal";
import { growWithContent, submitOnEnter } from "../ui/noteInput";

export const HIGHLIGHT_NAVIGATOR_VIEW = "highlight-navigator";

interface NavFootnote {
    id: string;
    text: string;
    line: number;
    displayNumber: number | null;
    refLine: number;
}

type NavItem = Highlight | NavFootnote;
type ListType = "highlights" | "footnotes";

/** The note being written in the panel, kept while the list is drawn again. */
interface NoteDraft {
    file: TFile;
    /** The highlight it annotates, or null for a footnote on its own. */
    highlight: Highlight | null;
    /** The footnote being edited, or null for a new one. */
    footnoteId: string | null;
    original: string;
    text: string;
}

/** How long a tap waits, in milliseconds, for the second one of a double tap. */
const DOUBLE_TAP_MS = 300;

/**
 * Enhanced Sidebar view that displays all highlights and footnotes in the current document.
 * Includes tabbed switching and split views for premium navigator experience.
 */
export class HighlightNavigatorView extends ItemView {
    plugin: ReadingHighlighterPlugin;
    highlights: Highlight[];
    footnotes: NavFootnote[];
    currentFile: TFile | null;
    viewMode: string;
    searchQuery: string;
    draft: NoteDraft | null = null;
    /** The text box of `draft`, while it is in the list. */
    draftInput: HTMLTextAreaElement | null = null;
    /** A tap on a phone waiting to see if it is a double tap. */
    pendingTap: { key: string; timer: number } | null = null;
    /** Obsidian's jump to a footnote, waiting for its reference to be drawn. */
    footnoteJump: number | null = null;

    constructor(leaf: WorkspaceLeaf, plugin: ReadingHighlighterPlugin) {
        super(leaf);
        this.plugin = plugin;
        this.highlights = [];
        this.footnotes = [];
        this.currentFile = null;
        this.viewMode = "highlights"; // 'highlights', 'footnotes', or 'split'
        this.searchQuery = ""; // Search filter
    }

    getViewType() {
        return HIGHLIGHT_NAVIGATOR_VIEW;
    }

    getDisplayText() {
        return "Highlights";
    }

    getIcon() {
        return "lamp";
    }

    async onOpen() {
        const container = this.containerEl.children[1] as HTMLElement;
        container.empty();
        container.addClass("highlight-navigator-container");

        // Header
        const header = container.createDiv({ cls: "highlight-navigator-header" });

        // View Mode Switcher
        const btnGroup = header.createDiv({ cls: "highlight-navigator-btn-group" });
        const modes = [
            { label: "Highlights", value: "highlights" },
            { label: "Footnotes", value: "footnotes" },
            { label: "Both", value: "split" },
        ];

        modes.forEach((m) => {
            const btn = btnGroup.createEl("button", { text: m.label, cls: "nav-btn" });
            if (this.viewMode === m.value) btn.addClass("is-active");

            btn.onclick = () => {
                btnGroup.querySelectorAll(".nav-btn").forEach((el) => el.removeClass("is-active"));
                btn.addClass("is-active");
                this.viewMode = m.value;
                this.renderContent();
            };
        });

        // Search Bar
        const searchContainer = container.createDiv({ cls: "highlight-navigator-search" });
        const searchInput = searchContainer.createEl("input", {
            type: "text",
            placeholder: "Search...",
            cls: "nav-search-input",
        });
        searchInput.oninput = (e) => {
            this.searchQuery = (e.target as HTMLInputElement).value.toLowerCase();
            this.renderContent();
        };

        // Content area
        this.contentEl = container.createDiv({ cls: "highlight-navigator-content" });

        // Footer with Export + Scan Vault
        const footer = container.createDiv({ cls: "highlight-navigator-footer" });
        const footerBtnGroup = footer.createDiv({ cls: "highlight-navigator-footer-buttons" });

        const exportBtn = footerBtnGroup.createEl("button", { text: "Export md", cls: "mod-cta" });
        exportBtn.onclick = () => void this.exportHighlights();
        exportBtn.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.openExportMenu(e);
        };

        const canvasBtn = footerBtnGroup.createEl("button", { text: "Canvas", cls: "mod-cta" });
        canvasBtn.onclick = () => void this.exportCurrentFileToCanvas();

        const scanBtn = footerBtnGroup.createEl("button", { text: "Scan vault", cls: "mod-cta" });
        scanBtn.onclick = () => void this.plugin.activateResearchView();

        const bulkBtn = footerBtnGroup.createEl("button", { text: "Bulk", cls: "mod-cta" });
        bulkBtn.onclick = (e) => this.openBulkMenu(e);

        // Register for file changes
        this.registerEvent(
            this.app.workspace.on("active-leaf-change", () => {
                void this.refresh();
            })
        );

        this.registerEvent(
            this.app.vault.on("modify", (file: TAbstractFile) => {
                if (this.currentFile && file.path === this.currentFile.path) {
                    void this.refresh(true);
                }
            })
        );

        void this.refresh();
    }

    async refresh(force = false) {
        let targetFile: TFile | null;

        if (force) {
            // Forced refresh (after an edit/removal, or on a modify event):
            // re-read the file we're already showing. Interacting with this
            // sidebar makes it the active leaf, so there may be no active
            // MarkdownView to read from — fall back to currentFile.
            targetFile = this.currentFile || this.app.workspace.getActiveViewOfType(MarkdownView)?.file || null;
            if (!targetFile) {
                return;
            }
        } else {
            // Following the active note (e.g. user switched files).
            const view = this.app.workspace.getActiveViewOfType(MarkdownView);

            // Prevent wiping list on brief focus loss
            if (!view || !view.file) {
                return;
            }

            // Only re-parse if the file actually changed.
            if (this.currentFile && view.file.path === this.currentFile.path) {
                return;
            }

            targetFile = view.file;
            // The note being written belongs to the file being left.
            await this.saveDraft();
        }

        this.currentFile = targetFile;

        try {
            const raw = await this.app.vault.read(targetFile);
            this.highlights = getHighlightsFromContent(raw);
            this.footnotes = this.getFootnotesFromContent(raw);
            this.renderContent();
        } catch (err) {
            this.showEmpty("Error loading content.");
            console.error(err);
        }
    }

    getFootnotesFromContent(raw: string): NavFootnote[] {
        const definitions = parseFootnotes(raw);

        // Walk the references in document order. This reproduces Obsidian's
        // Reading View numbering: each *defined* id gets the next sequential
        // number on its first appearance; repeats reuse it; undefined refs (e.g.
        // `[^foo]` with no definition) render as plain text and get no number.
        // The first reference's line is also the jump target, since the
        // reference lives in the body and scrolls reliably (the definition
        // section at the bottom is not line-addressable in Reading View).
        const displayNumberById = new Map<string, number>();
        const refLineById = new Map<string, number>();
        for (const { id, line } of parseFootnoteRefs(raw)) {
            if (!definitions.has(id) || displayNumberById.has(id)) continue;
            refLineById.set(id, line);
            displayNumberById.set(id, displayNumberById.size + 1);
        }

        let footnotes: NavFootnote[] = [...definitions.values()]
            .filter((def) => def.text)
            .map((def) => ({
                id: def.id,
                text: def.text,
                line: def.line,
                displayNumber: displayNumberById.get(def.id) ?? null,
                refLine: refLineById.get(def.id) ?? def.line,
            }));

        // Orphan handling is SCOPED, so normal notes are never affected.
        // "Grouped-notes style" notes — i.e. the Obsidian Web Clipper output,
        // which always defines a `[^0]` catch-all — produce many unreferenced
        // definitions (references that only existed inside removed tables/
        // figures/infoboxes). For those notes only, hide the orphans so every
        // entry has a clean sequential number matching Reading View. A normal,
        // hand-written note has no `[^0]` marker, so all of its definitions stay
        // visible exactly as before (orphans show their `[^id]`).
        const isGroupedNotesStyle = definitions.has("0");
        if (isGroupedNotesStyle) {
            footnotes = footnotes.filter((f) => f.displayNumber != null);
        }

        // Order to match Reading View: referenced footnotes by rendered number;
        // any retained orphans (normal notes only) sort to the end, in source order.
        footnotes.sort((a, b) => {
            if (a.displayNumber == null && b.displayNumber == null) return a.line - b.line;
            if (a.displayNumber == null) return 1;
            if (b.displayNumber == null) return -1;
            return a.displayNumber - b.displayNumber;
        });

        return footnotes;
    }

    showEmpty(message: string, container: HTMLElement = this.contentEl) {
        container.empty();
        container.createDiv({ cls: "highlight-navigator-empty", text: message });
    }

    /** The settings changed: the layout of the "Both" view is one of them. */
    settingsChanged() {
        if (this.currentFile) this.renderContent();
    }

    renderContent() {
        const { contentEl } = this;
        // Drawing the list again must not disturb a note being written.
        const input = this.draftInput;
        const typing = input?.isConnected && input.ownerDocument.activeElement === input;
        const selection: [number, number] | null = typing ? [input.selectionStart, input.selectionEnd] : null;
        this.draftInput = null;
        const found = this.followDraft();

        contentEl.empty();
        contentEl.removeClass("split-view");

        if (this.viewMode === "highlights") {
            this.renderList(contentEl, this.highlights, "highlights");
        } else if (this.viewMode === "footnotes") {
            this.renderList(contentEl, this.footnotes, "footnotes");
        } else if (this.viewMode === "split" && this.plugin.settings.annotationsUnderHighlights) {
            this.renderInterleaved(contentEl);
        } else if (this.viewMode === "split") {
            contentEl.addClass("split-view");
            const topHalf = contentEl.createDiv({ cls: "split-half split-top" });
            const bottomHalf = contentEl.createDiv({ cls: "split-half split-bottom" });
            this.renderList(topHalf, this.highlights, "highlights");
            this.renderList(bottomHalf, this.footnotes, "footnotes");
        }

        this.placeLostDraft(found);
        const drawn = this.currentDraftInput();
        if (drawn && selection) {
            drawn.focus({ preventScroll: true });
            drawn.setSelectionRange(selection[0], selection[1]);
        }
    }

    currentDraftInput(): HTMLTextAreaElement | null {
        return this.draftInput;
    }

    /** The footnotes of a highlight, as the list shows them. */
    notesOf(highlight: Highlight): NavFootnote[] {
        const ids = new Set(highlight.footnoteRefs.map((ref) => ref.id));
        return this.footnotes.filter((footnote) => ids.has(footnote.id));
    }

    /**
     * Both lists as one: each highlight with its annotations below it, then the
     * footnotes that belong to no highlight.
     */
    renderInterleaved(container: HTMLElement) {
        const matches = (item: NavItem) => !this.searchQuery || item.text.toLowerCase().includes(this.searchQuery);
        const attached = new Set(this.highlights.flatMap((h) => h.footnoteRefs.map((ref) => ref.id)));
        const others = this.footnotes.filter((footnote) => !attached.has(footnote.id));

        // A match in an annotation brings the highlight it is about with it.
        const highlights = this.highlights.filter((h) => matches(h) || this.notesOf(h).some(matches));
        const otherMatches = others.filter(matches);

        if (!highlights.length && !otherMatches.length) {
            this.showEmpty(
                this.searchQuery ? `No matches for "${this.searchQuery}".` : "No highlights or footnotes found.",
                container
            );
            return;
        }

        if (highlights.length) {
            this.renderStats(container, highlights.length, this.highlights.length, "highlight");
            const list = container.createDiv({ cls: "highlight-navigator-list" });
            highlights.forEach((highlight, index) => {
                const entry = list.createDiv({ cls: "highlight-navigator-entry" });
                this.renderHighlight(entry, highlight, index + 1);
                for (const footnote of this.notesOf(highlight)) {
                    if (this.isDraft(highlight, footnote.id)) this.renderDraft(entry);
                    else this.renderFootnote(entry, footnote, highlight);
                }
                // A new annotation, or one whose footnote has no text to list.
                if (this.isDraft(highlight, this.draft?.footnoteId ?? null)) this.renderDraft(entry);
            });
        }
        if (otherMatches.length) {
            this.renderStats(
                container,
                otherMatches.length,
                others.length,
                highlights.length ? "other footnote" : "footnote"
            );
            const list = container.createDiv({ cls: "highlight-navigator-list" });
            otherMatches.forEach((footnote) => this.renderFootnoteOrDraft(list, footnote));
        }
    }

    renderStats(container: HTMLElement, shown: number, total: number, noun: string) {
        const filtered = this.searchQuery && shown !== total ? ` (filtered from ${total})` : "";
        container
            .createDiv({ cls: "highlight-navigator-stats" })
            .createSpan({ text: `${shown} ${noun}${shown === 1 ? "" : "s"}${filtered}` });
    }

    renderList(container: HTMLElement, items: NavItem[], type: ListType) {
        // Filter items based on search query
        const filteredItems = items.filter((item) => {
            if (!this.searchQuery) return true;
            return item.text.toLowerCase().includes(this.searchQuery);
        });

        if (filteredItems.length === 0) {
            if (this.searchQuery) {
                this.showEmpty(`No matches for "${this.searchQuery}".`, container);
            } else {
                this.showEmpty(`No ${type} found.`, container);
            }
            return;
        }

        this.renderStats(
            container,
            filteredItems.length,
            items.length,
            type === "highlights" ? "highlight" : "footnote"
        );

        const list = container.createDiv({ cls: "highlight-navigator-list" });
        filteredItems.forEach((item, index) => {
            if (type === "highlights") {
                const highlight = item as Highlight;
                this.renderHighlight(list, highlight, index + 1);
                if (this.draft?.highlight && this.isDraft(highlight, this.draft.footnoteId)) this.renderDraft(list);
            } else {
                this.renderFootnoteOrDraft(list, item as NavFootnote);
            }
        });
    }

    renderHighlight(parent: HTMLElement, highlight: Highlight, number: number) {
        const el = parent.createDiv({ cls: "highlight-navigator-item" });
        // Without a colour of its own it is drawn in the theme's default, as
        // the research view draws it.
        el.createSpan({
            cls: "highlight-color-dot highlight-swatch reading-highlighter-swatch",
            attr: { "data-highlight": highlight.color ?? "plain" },
        });
        el.createSpan({ cls: "highlight-text", text: stripMarkdown(highlight.text) });
        this.addMenu(el, "Highlight actions", (evt) => this.openHighlightActionsMenu(highlight, evt));
        el.createSpan({ cls: "highlight-number", text: `${number}` });
        this.onRowClick(
            el,
            `highlight ${highlight.id}`,
            () => void this.jumpToHighlight(highlight),
            () => void this.editNote(highlight, highlight.footnoteId, highlight.annotation)
        );
    }

    /** A footnote: on its own, or as the annotation of the highlight above it. */
    renderFootnote(parent: HTMLElement, footnote: NavFootnote, highlight: Highlight | null = null) {
        const el = parent.createDiv({ cls: "highlight-navigator-item" });
        if (highlight) el.addClass("highlight-navigator-note");
        // Footnote indicator: show the number Obsidian renders in Reading View
        // (sequential by first appearance), not the literal id — those differ
        // for out-of-order names (e.g. Wikipedia imports). The source id is kept
        // in a tooltip. Unreferenced definitions have no rendered number, so
        // fall back to `[^id]`.
        const label = footnote.displayNumber != null ? `${footnote.displayNumber}` : `[^${footnote.id}]`;
        el.createSpan({ cls: "footnote-id", text: label, attr: { title: `[^${footnote.id}]` } });
        el.createSpan({ cls: "highlight-text", text: stripMarkdown(footnote.text) });
        this.addMenu(el, "Annotation actions", (evt) => this.openFootnoteActionsMenu(footnote, evt, highlight));
        this.onRowClick(
            el,
            `footnote ${footnote.id} ${highlight?.id ?? ""}`,
            // Below its highlight an annotation leads to the passage it is about;
            // on its own, to the footnote at the bottom of the note.
            () => void (highlight ? this.jumpToHighlight(highlight) : this.jumpToFootnote(footnote)),
            () => void this.editNote(highlight, footnote.id, footnote.text)
        );
    }

    renderFootnoteOrDraft(parent: HTMLElement, footnote: NavFootnote) {
        if (this.isDraft(null, footnote.id)) this.renderDraft(parent);
        else this.renderFootnote(parent, footnote);
    }

    /** The ⋯ button, hidden until hover on desktop and always there on mobile. */
    addMenu(el: HTMLElement, label: string, open: (evt: MouseEvent) => void) {
        const openMenu = (evt: MouseEvent) => {
            evt.preventDefault();
            evt.stopPropagation();
            open(evt);
        };
        const menuBtn = el.createEl("button", {
            cls: "highlight-item-menu",
            text: "⋯",
            attr: { "aria-label": label },
        });
        menuBtn.onclick = openMenu;
        el.oncontextmenu = openMenu;
    }

    /**
     * Click a row to jump, double-click it to write its note. On a phone a jump
     * closes the sidebar, so there a tap waits for a second one first.
     */
    onRowClick(el: HTMLElement, key: string, jump: () => void, edit: () => void) {
        const onButton = (evt: MouseEvent) => (evt.target as Element).closest("button") !== null;
        el.onclick = (evt) => {
            evt.preventDefault();
            evt.stopPropagation();
            if (!Platform.isMobile) {
                jump();
                return;
            }
            const pending = this.pendingTap;
            if (pending) window.clearTimeout(pending.timer);
            this.pendingTap = null;
            if (pending?.key === key) {
                edit();
                return;
            }
            const timer = window.setTimeout(() => {
                this.pendingTap = null;
                jump();
            }, DOUBLE_TAP_MS);
            this.pendingTap = { key, timer };
        };
        el.ondblclick = (evt) => {
            if (Platform.isMobile || onButton(evt)) return;
            evt.preventDefault();
            edit();
        };
    }

    isDraft(highlight: Highlight | null, footnoteId: string | null): boolean {
        const draft = this.draft;
        if (!draft || draft.file !== this.currentFile || draft.footnoteId !== footnoteId) return false;
        if (!draft.highlight || !highlight) return draft.highlight === highlight;
        return draft.highlight.id === highlight.id && draft.highlight.text === highlight.text;
    }

    /** Write a note in the panel: a highlight's annotation, or a footnote. */
    async editNote(highlight: Highlight | null, footnoteId: string | null, text: string) {
        if (this.footnoteJump !== null) window.clearTimeout(this.footnoteJump);
        this.footnoteJump = null;
        const file = this.currentFile;
        if (!file || (this.isDraft(highlight, footnoteId) && this.draftInput)) return;
        if (!(await this.saveDraft())) return;
        this.draft = { file, highlight, footnoteId, original: text, text };
        this.renderContent();
        const input = this.draftInput;
        input?.focus();
        input?.setSelectionRange(text.length, text.length);
        input?.closest(".highlight-navigator-editor")?.scrollIntoView({ block: "nearest" });
    }

    renderDraft(parent: HTMLElement): HTMLElement | null {
        const draft = this.draft;
        if (!draft || this.draftInput) return null;
        const editor = parent.createDiv({ cls: "highlight-navigator-editor" });
        const input = editor.createEl("textarea", {
            cls: "highlight-navigator-input",
            attr: { placeholder: "Write a note...", "aria-label": "Annotation" },
        });
        this.draftInput = input;
        input.value = draft.text;
        input.addEventListener("input", () => {
            draft.text = input.value;
        });
        growWithContent(input);
        const save = () => void this.saveDraft();
        submitOnEnter(input, save);
        input.addEventListener("keydown", (evt) => {
            if (evt.key !== "Escape" || evt.isComposing) return;
            evt.preventDefault();
            evt.stopPropagation();
            this.discardDraft();
        });

        const buttons = editor.createDiv({ cls: "highlight-navigator-editor-buttons" });
        buttons.createEl("button", { text: "Cancel" }).onclick = () => this.discardDraft();
        buttons.createEl("button", { text: "Save", cls: "mod-cta" }).onclick = save;
        return editor;
    }

    /**
     * If what the draft annotates is gone from the note, keep what was written
     * in sight, above the list.
     */
    placeLostDraft(found: boolean) {
        const draft = this.draft;
        if (!draft || this.draftInput || found || draft.file !== this.currentFile) return;
        const list = this.contentEl.querySelector<HTMLElement>(".split-top") ?? this.contentEl;
        const editor = this.renderDraft(list);
        if (editor) list.prepend(editor);
    }

    /**
     * Follow what the draft annotates when an edit elsewhere moved it. False if
     * the note no longer has it. It may still be hidden by the search.
     */
    followDraft(): boolean {
        const draft = this.draft;
        if (!draft || draft.file !== this.currentFile) return true;
        if (!draft.highlight) return this.footnotes.some((footnote) => footnote.id === draft.footnoteId);
        const now = locateHighlight({ highlights: this.highlights, footnotes: new Map() }, draft.highlight);
        if (now) draft.highlight = now;
        return now !== null;
    }

    discardDraft() {
        this.draft = null;
        this.renderContent();
    }

    /**
     * Write the note being edited, if it changed. False when it could not be
     * written; it then stays open, so nothing typed is lost.
     */
    async saveDraft(): Promise<boolean> {
        const draft = this.draft;
        if (!draft) return true;
        this.draft = null;
        if (draft.text.trim() === draft.original.trim()) {
            this.renderContent();
            return true;
        }
        let saved = false;
        try {
            saved = await this.plugin.saveAnnotation(draft.file, draft.highlight, draft.footnoteId, draft.text);
        } catch (err) {
            console.error("Reader Highlighter Tags: failed to save the annotation.", err);
            this.plugin.notify("Failed to save the annotation.");
        }
        if (!saved && !this.draft) this.draft = draft;
        await this.refresh(true);
        return saved;
    }

    async copyItemText(item: NavItem) {
        const text = (item?.text ?? "").trim();
        if (!text) {
            this.plugin.notify("Nothing to copy.");
            return;
        }
        await this.plugin.copyHighlightText(text);
    }

    openHighlightActionsMenu(item: Highlight, event: MouseEvent) {
        const currentFile = this.currentFile;
        if (!currentFile) return;

        const menu = new Menu();
        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Copy")
                .setIcon("copy")
                .onClick(() => void this.copyItemText(item));
        });

        if (this.plugin.settings.enableAnnotations || item.annotation) {
            menu.addItem((mi: MenuItem) => {
                mi.setTitle(item.annotation ? "Edit annotation" : "Add annotation")
                    .setIcon("message-square")
                    .onClick(() => void this.editNote(item, item.footnoteId, item.annotation));
            });
        }

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Edit…")
                .setIcon("pencil")
                .onClick(() => this.plugin.editHighlight(currentFile, item, () => void this.refresh(true)));
        });

        menu.addSeparator();

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Remove highlight")
                .setIcon("trash-2")
                .onClick(() => void this.removeSingleHighlight(item));
        });

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Remove all highlights (note)")
                .setIcon("eraser")
                .setWarning(true)
                .onClick(async () => {
                    await this.plugin.removeAllHighlightsInFile(currentFile);
                    await this.refresh(true);
                });
        });

        menu.showAtMouseEvent(event);
    }

    /**
     * Delete one highlight, leaving its text in place. Removing a single
     * highlight previously meant opening the edit modal, which is several taps
     * for the most common cleanup there is.
     */
    async removeSingleHighlight(item: Highlight) {
        const currentFile = this.currentFile;
        if (!currentFile) return;
        try {
            await this.plugin.saveUndoState(currentFile);
            let found = false;
            const result = await this.app.vault.process(currentFile, (data) => {
                const highlight = locateHighlight(parseHighlights(data), item);
                if (!highlight) return data;
                found = true;
                return removeHighlightFromRaw(data, highlight);
            });
            if (found) {
                await this.plugin.recordUndoResult(currentFile, result);
                this.plugin.noticeWithUndo("Highlight removed.");
            } else {
                this.plugin.notify("Highlight not found (it may have moved).");
            }
            await this.refresh(true);
        } catch (err) {
            console.error("Reader Highlighter Tags: failed to remove highlight.", err);
            this.plugin.notify("Failed to remove highlight.");
        }
    }

    openFootnoteActionsMenu(item: NavFootnote, event: MouseEvent, highlight: Highlight | null = null) {
        const currentFile = this.currentFile;
        if (!currentFile) return;

        const menu = new Menu();
        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Copy")
                .setIcon("copy")
                .onClick(() => void this.copyItemText(item));
        });

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Edit annotation")
                .setIcon("message-square")
                .onClick(() => void this.editNote(highlight, item.id, item.text));
        });

        menu.addSeparator();

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Remove annotation")
                .setIcon("trash-2")
                .setWarning(true)
                .onClick(async () => {
                    await this.plugin.removeAnnotationById(currentFile, item.id);
                    await this.refresh(true);
                });
        });

        menu.addSeparator();

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Remove all annotations (note)")
                .setIcon("eraser")
                .setWarning(true)
                .onClick(async () => {
                    await this.plugin.removeAllAnnotations(currentFile);
                    await this.refresh(true);
                });
        });

        menu.showAtMouseEvent(event);
    }

    openBulkMenu(event: MouseEvent) {
        const currentFile = this.currentFile;
        if (!currentFile) return;

        const menu = new Menu();
        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Merge adjacent highlights (note)")
                .setIcon("git-merge")
                .onClick(async () => {
                    await this.plugin.mergeAdjacentHighlightsInFile(currentFile);
                    void this.refresh(true);
                });
        });

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Recolour highlights (note)…")
                .setIcon("palette")
                .onClick(() => {
                    new BulkRecolorModal(this.plugin, currentFile, () => {
                        void this.refresh(true);
                    }).open();
                });
        });

        menu.addSeparator();

        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Convert HTML highlights to native (note)")
                .setIcon("wand")
                .onClick(async () => {
                    await this.plugin.convertHtmlHighlightsInFile(currentFile);
                    void this.refresh(true);
                });
        });

        menu.showAtMouseEvent(event);
    }

    /**
     * Go to a highlight. In Reading view only the highlight is shown: the note
     * scrolls to it and it alone is outlined for a moment. Jumping to its line
     * made Obsidian flash the whole block holding it — a long paragraph, or the
     * whole note when the note is one block.
     */
    async jumpToHighlight(highlight: Highlight) {
        const leaf = this.app.workspace.getMostRecentLeaf();
        const view = leaf && leaf.view instanceof MarkdownView ? leaf.view : null;
        if (!leaf || !view || view.getMode() !== "preview") {
            await this.jumpToLine(highlight.line);
            return;
        }
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
        // Brings the highlight's section into view, so Reading view draws it.
        view.previewMode.applyScroll(highlight.line);
        this.collapseSidebarOnMobile();
        const raw = view.file ? await this.app.vault.cachedRead(view.file) : "";
        const mark = await this.findRenderedHighlight(view, highlight, raw);
        if (!mark) return;
        mark.scrollIntoView({ block: "center" });
        mark.removeClass("reading-highlighter-flash");
        // Read the layout so the outline starts again when clicked twice.
        void mark.offsetWidth;
        mark.addClass("reading-highlighter-flash");
        window.setTimeout(() => mark.removeClass("reading-highlighter-flash"), 1600);
    }

    /**
     * The rendered `<mark>` of a highlight, once Reading view has drawn it. In a
     * section whose lines are not known, the same words may be highlighted
     * twice: of the matching marks the nearest to where the note scrolled to is
     * taken.
     */
    async findRenderedHighlight(view: MarkdownView, highlight: Highlight, raw = ""): Promise<HTMLElement | null> {
        const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
        const wanted = normalize(stripMarkdown(highlight.text));
        if (!wanted) return null;
        for (let attempt = 0; attempt < 10; attempt++) {
            const root = view.previewMode.containerEl;
            const exact = raw ? markOfHighlight(root, highlight, raw) : null;
            if (exact) return exact;
            const top = root.getBoundingClientRect().top;
            const candidates = Array.from(root.querySelectorAll<HTMLElement>("mark")).filter((mark) => {
                const text = normalize(mark.textContent ?? "");
                return text === wanted || (text.length > 0 && (text.includes(wanted) || wanted.includes(text)));
            });
            if (candidates.length) {
                const distance = (mark: HTMLElement) => Math.abs(mark.getBoundingClientRect().top - top);
                return candidates.reduce((best, mark) => (distance(mark) < distance(best) ? mark : best));
            }
            await new Promise((resolve) => window.setTimeout(resolve, 60));
        }
        return null;
    }

    async jumpToLine(line: number) {
        const leaf = this.app.workspace.getMostRecentLeaf();
        if (leaf && leaf.view instanceof MarkdownView) {
            leaf.setEphemeralState({
                line: line,
                focus: true,
            });
        }
        this.collapseSidebarOnMobile();
    }

    /**
     * Jump to a footnote's *definition* (the entry at the bottom), not its
     * inline reference. In an editor (source/Live Preview) the definition line
     * is directly scrollable. In Reading View the definition lives in an
     * aggregated, virtualized section that is not line-addressable, so we bring
     * the reference into view and then trigger Obsidian's own footnote
     * navigation by clicking the rendered reference link — that scrolls to the
     * definition and flashes it. If the link can't be found we fall back to the
     * reference, so behavior never regresses below "show me where it's used".
     */
    async jumpToFootnote(item: NavFootnote) {
        const leaf = this.app.workspace.getMostRecentLeaf();
        const view = leaf && leaf.view instanceof MarkdownView ? leaf.view : null;

        if (!leaf || !view) {
            this.collapseSidebarOnMobile();
            return;
        }

        if (view.getMode() !== "preview" || item.displayNumber == null) {
            // Editor mode, or an unreferenced (orphan) footnote that has no
            // rendered reference to click: scroll straight to the definition line.
            leaf.setEphemeralState({ line: item.line, focus: true });
            this.collapseSidebarOnMobile();
            return;
        }

        // Reading View: surface the reference, then hand off to Obsidian's
        // native footnote scroll/flash via the rendered reference link.
        leaf.setEphemeralState({ line: item.refLine ?? item.line, focus: true });
        this.footnoteJump = window.setTimeout(() => {
            this.footnoteJump = null;
            const anchor = this.findFootnoteRefAnchor(view.contentEl, item);
            if (anchor) {
                anchor.click();
            }
        }, 120);

        this.collapseSidebarOnMobile();
    }

    findFootnoteRefAnchor(root: HTMLElement, item: NavFootnote): HTMLAnchorElement | null {
        if (!root) return null;
        const anchors = root.querySelectorAll<HTMLAnchorElement>(
            "sup.footnote-ref a, a.footnote-ref, sup[id^='fnref'] a"
        );
        const wanted = item.displayNumber != null ? String(item.displayNumber) : null;

        if (wanted) {
            for (const a of Array.from(anchors)) {
                // Reading View renders the sequential number as the link text.
                if ((a.textContent || "").replace(/\D/g, "") === wanted) {
                    return a;
                }
            }
        }
        return anchors.length ? anchors[0] : null;
    }

    collapseSidebarOnMobile() {
        if (!Platform.isMobile) return;
        const root = this.leaf.getRoot();
        if (root === this.app.workspace.leftSplit) {
            this.app.workspace.leftSplit.collapse();
        } else if (root === this.app.workspace.rightSplit) {
            this.app.workspace.rightSplit.collapse();
        }
    }

    async exportHighlights() {
        const currentFile = this.currentFile;
        if (!currentFile) return;

        try {
            const { exportHighlightsToMD } = await import("../utils/export");
            const exportPath = await exportHighlightsToMD(this.app, currentFile);

            // Open the exported file
            const exportFile = this.app.vault.getAbstractFileByPath(exportPath);
            if (exportFile instanceof TFile) {
                await this.app.workspace.getLeaf("tab").openFile(exportFile);
            }
        } catch (err) {
            console.error(err);
        }
    }

    openExportMenu(event: MouseEvent) {
        if (!this.currentFile) return;

        const menu = new Menu();
        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Export md")
                .setIcon("file-text")
                .onClick(() => void this.exportHighlights());
        });
        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Export JSON")
                .setIcon("code")
                .onClick(() => void this.exportHighlightsJSON());
        });
        menu.addItem((mi: MenuItem) => {
            mi.setTitle("Export CSV")
                .setIcon("table")
                .onClick(() => void this.exportHighlightsCSV());
        });

        menu.showAtMouseEvent(event);
    }

    async exportHighlightsJSON() {
        const currentFile = this.currentFile;
        if (!currentFile) return;
        try {
            const { exportHighlightsToJSON } = await import("../utils/export");
            const exportPath = await exportHighlightsToJSON(this.app, currentFile);
            const exportFile = this.app.vault.getAbstractFileByPath(exportPath);
            if (exportFile instanceof TFile) {
                await this.app.workspace.getLeaf("tab").openFile(exportFile);
            }
        } catch (err) {
            console.error(err);
        }
    }

    async exportHighlightsCSV() {
        const currentFile = this.currentFile;
        if (!currentFile) return;
        try {
            const { exportHighlightsToCSV } = await import("../utils/export");
            const exportPath = await exportHighlightsToCSV(this.app, currentFile);
            const exportFile = this.app.vault.getAbstractFileByPath(exportPath);
            if (exportFile instanceof TFile) {
                await this.app.workspace.getLeaf("tab").openFile(exportFile);
            }
        } catch (err) {
            console.error(err);
        }
    }

    async exportCurrentFileToCanvas() {
        const currentFile = this.currentFile;
        if (!currentFile) return;

        try {
            const { exportHighlightsToCanvas } = await import("../utils/canvas");

            // Map current highlights to the format expected by canvas util
            const highlights: HighlightWithFile[] = this.highlights.map((h) => ({
                ...h,
                file: currentFile,
            }));

            if (highlights.length === 0) {
                this.plugin.notify("No highlights to export.");
                return;
            }

            this.plugin.notify("Generating canvas...");
            const exportPath = await exportHighlightsToCanvas(this.app, highlights);

            const file = this.app.vault.getAbstractFileByPath(exportPath);
            if (file instanceof TFile) {
                await this.app.workspace.getLeaf("tab").openFile(file);
            }
        } catch (err) {
            console.error(err);
        }
    }

    async onClose() {
        if (this.pendingTap) window.clearTimeout(this.pendingTap.timer);
        await this.saveDraft();
    }
}
