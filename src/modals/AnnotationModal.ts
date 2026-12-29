import { App, Modal, TextAreaComponent } from "obsidian";
import { growWithContent, keepAboveKeyboard, submitOnEnter } from "../ui/noteInput";

/**
 * Modal for writing the annotation of a passage, a new one or the one it has.
 * Annotations are footnotes at the bottom of the document.
 */
export class AnnotationModal extends Modal {
    onSubmit: (comment: string) => void;
    original: string;
    comment: string;

    constructor(app: App, onSubmit: (comment: string) => void, existing = "") {
        super(app);
        this.onSubmit = onSubmit;
        this.original = existing;
        this.comment = existing;
    }

    onOpen() {
        const { contentEl } = this;
        const editing = this.original !== "";
        this.modalEl.addClass("reading-highlighter-annotation-modal");

        // Add class to container to manage animations
        const modalContainer = this.containerEl ?? this.modalEl?.closest?.(".modal-container");
        if (modalContainer) {
            modalContainer.classList.add("reading-highlighter-modal-container");
        }

        contentEl.createEl("h2", { text: editing ? "Edit annotation" : "Add annotation" });

        contentEl.createEl("p", {
            text: editing
                ? "Stored as a footnote at the bottom of the document. Clear the text to remove it."
                : "Your comment will be added as a footnote at the bottom of the document.",
            cls: "annotation-description",
        });

        const textArea = new TextAreaComponent(contentEl);
        textArea.inputEl.addClass("annotation-textarea");
        textArea.setPlaceholder("Enter your annotation...");
        textArea.setValue(this.comment);
        textArea.onChange((value) => {
            this.comment = value;
        });
        growWithContent(textArea.inputEl);
        submitOnEnter(textArea.inputEl, () => this.submit());

        // Focus the textarea
        window.setTimeout(() => textArea.inputEl.focus(), 50);

        // Footer with buttons
        const footer = this.modalEl.createDiv({ cls: "modal-footer" });

        const cancelBtn = footer.createEl("button", { text: "Cancel" });
        cancelBtn.onclick = () => this.close();

        const submitBtn = footer.createEl("button", { text: editing ? "Save" : "Add annotation", cls: "mod-cta" });
        submitBtn.onclick = () => this.submit();
        keepAboveKeyboard(this);
    }

    submit() {
        const comment = this.comment.trim();
        if (comment !== this.original.trim()) this.onSubmit(comment);
        this.close();
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
}
