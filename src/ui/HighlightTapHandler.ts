import { MarkdownView, Menu, Platform, TFile } from "obsidian";
import type ReadingHighlighterPlugin from "../main";
import { highlightOfMark, sourcePathOf } from "../utils/renderedHighlights";
import { extrasOf, joinWords, type Highlight } from "../utils/highlights";

const TAPPABLE_CLASS = "reading-highlighter-tappable";

/** Things inside a highlight that do something of their own when clicked. */
const OWN_ACTION = "a, button, input, select, textarea, summary, audio, video";

/** How long a click waits, in milliseconds, to see if it is a double click. */
const DOUBLE_CLICK_MS = 250;

/**
 * Clicking or tapping a highlight in Reading view opens a menu for it, so it
 * can be annotated or edited without selecting its text again.
 */
export class HighlightTapHandler {
    plugin: ReadingHighlighterPlugin;
    /** Whether text was selected when the button went down: the click clears it. */
    hadSelection = false;
    pending: number | null = null;

    constructor(plugin: ReadingHighlighterPlugin) {
        this.plugin = plugin;
        plugin.register(() => this.cancel());
    }

    register(doc: Document) {
        const selecting = () => doc.defaultView?.getSelection()?.isCollapsed === false;
        this.plugin.registerDomEvent(
            doc,
            "pointerdown",
            () => {
                this.hadSelection = selecting();
                this.cancel();
            },
            { capture: true }
        );
        this.plugin.registerDomEvent(doc, "click", (evt) => {
            if (this.hadSelection || selecting()) return;
            const mark = this.markFor(evt);
            if (!mark) return;
            const position = { x: evt.clientX, y: evt.clientY };
            const open = () => this.plugin.runAction(this.openMenu(mark, position));
            if (Platform.isMobile) {
                open();
                return;
            }
            // Double-clicking selects a word, in a highlight as anywhere else.
            this.pending = window.setTimeout(() => {
                this.pending = null;
                if (!selecting()) open();
            }, DOUBLE_CLICK_MS);
        });
    }

    cancel() {
        if (this.pending !== null) window.clearTimeout(this.pending);
        this.pending = null;
    }

    /** Give the marks in `el` a pointer cursor, or take it away. */
    markTappable(el: HTMLElement) {
        const on = this.plugin.settings.enableHighlightMenu;
        el.querySelectorAll("mark").forEach((mark) => mark.toggleClass(TAPPABLE_CLASS, on));
    }

    /** The highlight a click is meant for, if any. */
    markFor(evt: MouseEvent): HTMLElement | null {
        if (!this.plugin.settings.enableHighlightMenu || evt.defaultPrevented || evt.button !== 0) return null;
        if (evt.metaKey || evt.ctrlKey || evt.shiftKey || evt.altKey) return null;
        const target = evt.target as Element | null;
        const mark = target?.closest?.<HTMLElement>("mark");
        if (!mark) return null;
        const own = target?.closest(OWN_ACTION);
        return own && mark.contains(own) ? null : mark;
    }

    viewHolding(mark: Element): MarkdownView | null {
        return this.plugin.readingViews().find((view) => view.contentEl.contains(mark)) ?? null;
    }

    async openMenu(mark: HTMLElement, position: { x: number; y: number }) {
        const view = this.viewHolding(mark);
        if (!view?.file) return;
        const { app } = this.plugin;
        // A highlight in an embedded note is that note's.
        const path = sourcePathOf(mark);
        const file = path ? app.vault.getAbstractFileByPath(path) : view.file;
        if (!(file instanceof TFile)) return;

        const highlight = highlightOfMark(mark, await app.vault.read(file));
        if (!highlight) {
            this.plugin.notify("Could not tell which highlight this is. Use the highlight navigator to edit it.");
            return;
        }
        this.menuFor(file, highlight).showAtPosition(position, mark.ownerDocument);
    }

    menuFor(file: TFile, highlight: Highlight): Menu {
        const menu = new Menu();
        if (this.plugin.settings.enableAnnotations || highlight.annotation) {
            menu.addItem((item) =>
                item
                    .setTitle(highlight.annotation ? "Edit annotation" : "Add annotation")
                    .setIcon("message-square")
                    .onClick(() => this.plugin.editAnnotation(file, highlight))
            );
        }
        menu.addItem((item) =>
            item
                .setTitle("Edit highlight…")
                .setIcon("pencil")
                .onClick(() => this.plugin.editHighlight(file, highlight))
        );
        menu.addItem((item) =>
            item
                .setTitle("Copy")
                .setIcon("copy")
                .onClick(() => void this.plugin.copyHighlightText(highlight.text))
        );
        menu.addSeparator();
        menu.addItem((item) =>
            item
                .setTitle("Remove highlight")
                .setIcon("trash-2")
                .onClick(() => this.plugin.runAction(this.plugin.removeHighlight(file, highlight)))
        );
        const extras = extrasOf(highlight);
        if (extras.length) {
            menu.addItem((item) =>
                item
                    .setTitle(`Remove all: ${joinWords(["highlight", ...extras])}`)
                    .setIcon("eraser")
                    .onClick(() => this.plugin.runAction(this.plugin.removeHighlight(file, highlight, true)))
            );
        }
        return menu;
    }
}
