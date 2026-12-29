import { Platform, type Modal } from "obsidian";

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

/**
 * On a phone, keep a dialog in the part of the screen the keyboard leaves, with
 * the box being written in in view. Obsidian gives the keyboard's height as
 * `--keyboard-height`, which styles.css reads; what covers the screen without
 * it is measured here.
 */
export function keepAboveKeyboard(modal: Modal): void {
    const { modalEl, contentEl } = modal;
    const win = modalEl.ownerDocument.defaultView;
    if (!Platform.isMobile || !win) return;
    const viewport = win.visualViewport;
    const showInput = () => {
        const active = modalEl.ownerDocument.activeElement;
        if (active && contentEl.contains(active)) active.scrollIntoView({ block: "nearest" });
    };
    const measure = () => {
        const covered = viewport ? win.innerHeight - viewport.height - viewport.offsetTop : 0;
        modalEl.setCssProps({ "--rht-covered": `${Math.max(0, Math.round(covered))}px` });
    };
    // The dialog gets shorter when the keyboard comes up, whoever says so, and
    // has no size once it is closed.
    const resized = new ResizeObserver(() => {
        if (modalEl.isConnected) {
            showInput();
            return;
        }
        resized.disconnect();
        viewport?.removeEventListener("resize", measure);
    });
    resized.observe(modalEl);
    viewport?.addEventListener("resize", measure);
    contentEl.addEventListener("focusin", showInput);
    contentEl.addEventListener("input", showInput);
    measure();
}
