import { Platform } from "obsidian";

/** Let a text box grow with what is written in it; styles.css sets the limits. */
export function growWithContent(input: HTMLTextAreaElement): void {
    input.addClass("reading-highlighter-note-input");
    const fit = () => {
        input.setCssProps({ "--rht-input-height": "auto" });
        // The borders are outside scrollHeight but inside the box's height.
        const borders = input.offsetHeight - input.clientHeight;
        input.setCssProps({ "--rht-input-height": `${input.scrollHeight + borders}px` });
    };
    input.addEventListener("input", fit);
    fit();
}

/**
 * Enter saves a note and Shift+Enter starts a new line. A phone's keyboard has
 * no Shift+Enter, so there Enter is a new line and the button saves. Enter that
 * accepts a word from an input method never saves.
 */
export function submitOnEnter(input: HTMLTextAreaElement, submit: () => void): void {
    input.addEventListener("keydown", (evt) => {
        if (evt.key !== "Enter" || evt.isComposing) return;
        const forced = evt.metaKey || evt.ctrlKey;
        if (!forced && (evt.shiftKey || Platform.isMobile)) return;
        evt.preventDefault();
        submit();
    });
}
