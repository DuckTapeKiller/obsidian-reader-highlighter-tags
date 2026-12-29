// Issue 1: the navigator's per-highlight menu must be able to delete just that
// highlight, leaving its text and every other highlight untouched.
import { describe, it, expect } from "vitest";
import ReadingHighlighterPlugin from "../src/main";
import { HighlightNavigatorView } from "../src/views/HighlightNavigator";
import { parseHighlights } from "../src/utils/highlights";
import { createObsidianWindow } from "./dom-helpers.js";

createObsidianWindow();

function harness(raw) {
    let current = raw;
    const refreshed = [];
    const ctx = {
        currentFile: { path: "n.md" },
        plugin: {
            saveUndoState: async () => {},
            recordUndoResult: async () => {},
            noticeWithUndo: () => {},
            notify: () => {},
        },
        app: {
            vault: {
                process: async (_f, fn) => {
                    current = fn(current);
                    return current;
                },
            },
        },
        refresh: async () => refreshed.push(true),
    };
    ctx.plugin.app = ctx.app;
    ctx.plugin.removeHighlight = ReadingHighlighterPlugin.prototype.removeHighlight;
    return { ctx, out: () => current, refreshed };
}

const removeSingle = HighlightNavigatorView.prototype.removeSingleHighlight;

describe("remove a single highlight from the navigator", () => {
    it("removes only the chosen highlight, keeping its text", async () => {
        const raw = "Alpha ==one== beta ==two== gamma.";
        const { ctx, out } = harness(raw);
        const target = parseHighlights(raw).highlights[1];
        await removeSingle.call(ctx, target);
        expect(out()).toBe("Alpha ==one== beta two gamma.");
    });

    it("removes the first when the first is chosen", async () => {
        const raw = "Alpha ==one== beta ==two== gamma.";
        const { ctx, out } = harness(raw);
        await removeSingle.call(ctx, parseHighlights(raw).highlights[0]);
        expect(out()).toBe("Alpha one beta ==two== gamma.");
    });

    it("handles an <mark> highlight too", async () => {
        const raw = 'Start <mark style="background: #ff0; color: black;">inner</mark> end.';
        const { ctx, out } = harness(raw);
        await removeSingle.call(ctx, parseHighlights(raw).highlights[0]);
        expect(out()).toBe("Start inner end.");
    });

    it("leaves the note alone when the highlight has since moved", async () => {
        const raw = "Alpha ==one== beta.";
        const target = parseHighlights(raw).highlights[0];
        const { ctx, out } = harness("Completely different text.");
        await removeSingle.call(ctx, target);
        expect(out()).toBe("Completely different text.");
    });

    it("refreshes the panel afterwards", async () => {
        const raw = "Alpha ==one== beta.";
        const { ctx, refreshed } = harness(raw);
        await removeSingle.call(ctx, parseHighlights(raw).highlights[0]);
        expect(refreshed).toHaveLength(1);
    });

    it("removes the tags and the annotation too when asked", async () => {
        const raw = "Alpha #a ==one[^1]== beta.\n\n[^1]: Note.\n";
        const { ctx, out } = harness(raw);
        const target = parseHighlights(raw).highlights[0];
        await removeSingle.call(ctx, target);
        expect(out()).toBe("Alpha #a one[^1] beta.\n\n[^1]: Note.\n");
        const again = harness(raw);
        await removeSingle.call(again.ctx, target, true);
        expect(again.out()).toBe("Alpha one beta.\n");
    });
});
