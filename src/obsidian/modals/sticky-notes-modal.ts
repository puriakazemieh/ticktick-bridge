import { App, Modal, Notice, setIcon } from "obsidian";
import type { StickyNoteItem } from "../types";

export class StickyNotesModal extends Modal {
  constructor(
    app: App,
    private notes: () => StickyNoteItem[],
    private saveNotes: (next: StickyNoteItem[]) => Promise<void>,
    private onConvertToTask?: (text: string) => Promise<void>
  ) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("ticktick-modal", "ticktick-quadrant-config-modal");
    this.titleEl.setText("یادداشت‌های سریع (Sticky Notes)");
    this.render();
  }

  private render() {
    this.contentEl.empty();
    const scrollBody = this.contentEl.createDiv({ cls: "ticktick-quadrant-config-scroll" });
    const wrap = scrollBody.createDiv({ cls: "ticktick-quadrant-config-form" });

    const newNoteInput = wrap.createEl("textarea", {
      cls: "ticktick-sticky-input",
      attr: { rows: "3", placeholder: "یادداشت سریع بنویسید..." }
    });
    newNoteInput.dir = "rtl";

    const addRow = wrap.createDiv({ cls: "ticktick-template-actions" });
    const addBtn = addRow.createEl("button", { cls: "mod-cta", text: "افزودن یادداشت" });
    addBtn.addEventListener("click", async () => {
      const text = newNoteInput.value.trim();
      if (!text) return;
      const next: StickyNoteItem[] = [
        { id: crypto.randomUUID(), text, updatedAt: new Date().toISOString() },
        ...this.notes(),
      ];
      await this.saveNotes(next);
      this.render();
    });

    const list = this.notes();
    if (list.length === 0) {
      wrap.createDiv({ cls: "ticktick-matrix-empty", text: "یادداشت سریعی ثبت نشده است." });
    } else {
      for (const note of list) {
        const card = wrap.createDiv({ cls: "ticktick-sticky-card" });
        const textEl = card.createEl("div", { cls: "ticktick-sticky-text", text: note.text });
        textEl.dir = "rtl";

        const btns = card.createDiv({ cls: "ticktick-template-actions" });
        if (this.onConvertToTask) {
          const toTaskBtn = btns.createEl("button", {
            cls: "tb-btn-icon",
            attr: { "aria-label": "تبدیل به تسک", title: "تبدیل به تسک" }
          });
          setIcon(toTaskBtn, "check-square");
          toTaskBtn.addEventListener("click", async () => {
            this.close();
            await this.onConvertToTask?.(note.text);
          });
        }
        const delBtn = btns.createEl("button", {
          cls: "tb-btn-icon",
          attr: { "aria-label": "حذف یادداشت", title: "حذف یادداشت" }
        });
        setIcon(delBtn, "trash-2");
        delBtn.addEventListener("click", async () => {
          const next = this.notes().filter(n => n.id !== note.id);
          await this.saveNotes(next);
          new Notice("یادداشت حذف شد.");
          this.render();
        });
      }
    }

    const actions = this.contentEl.createDiv({ cls: "modal-button-container ticktick-modal-actions-bar ticktick-quadrant-config-actions" });
    actions.createEl("button", { text: "بستن" }).addEventListener("click", () => this.close());
  }

  onClose() {
    this.contentEl.empty();
  }
}
