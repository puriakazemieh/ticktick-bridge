import { App, Modal, Notice, setIcon } from "obsidian";
import { todayInZone } from "../../core/date.js";
import { daysBetween } from "../../core/timeline.js";
import { formatPersianDate } from "../../core/persian-date.js";
import { JalaliDatePicker } from "../components/jalali-date-picker";
import type { CountdownItem } from "../types";

export class CountdownModal extends Modal {
  private newTargetDate = "";

  constructor(
    app: App,
    private timeZone: string,
    private countdowns: () => CountdownItem[],
    private saveCountdowns: (next: CountdownItem[]) => Promise<void>
  ) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("ticktick-modal", "ticktick-quadrant-config-modal");
    this.titleEl.setText("شمارش معکوس رویدادها (Countdown)");
    this.newTargetDate = todayInZone(this.timeZone);
    this.render();
  }

  private render() {
    this.contentEl.empty();
    const scrollBody = this.contentEl.createDiv({ cls: "ticktick-quadrant-config-scroll" });
    const wrap = scrollBody.createDiv({ cls: "ticktick-quadrant-config-form" });
    const today = todayInZone(this.timeZone);

    const items = [...this.countdowns()].sort((a, b) => a.targetDate.localeCompare(b.targetDate));
    if (items.length === 0) {
      wrap.createDiv({
        cls: "ticktick-matrix-empty",
        text: "هنوز رویدادی برای شمارش معکوس ثبت نشده است."
      });
    } else {
      for (const item of items) {
        const diff = daysBetween(today, item.targetDate);
        const card = wrap.createDiv({ cls: "ticktick-template-card" });
        const info = card.createDiv({ cls: "ticktick-template-info" });
        info.createDiv({ cls: "ticktick-template-name", text: item.title });
        const metaText = item.note
          ? `${formatPersianDate(item.targetDate)} · ${item.note}`
          : formatPersianDate(item.targetDate);
        info.createDiv({ cls: "ticktick-template-meta", text: metaText });

        const right = card.createDiv({ cls: "ticktick-template-actions" });
        const badgeText = diff === 0
          ? "امروز!"
          : diff > 0
            ? `${diff} روز مانده`
            : `${Math.abs(diff)} روز گذشته`;
        right.createSpan({
          cls: `ticktick-countdown-badge ${diff === 0 ? "is-today" : diff < 0 ? "is-past" : ""}`,
          text: badgeText
        });

        const delBtn = right.createEl("button", { cls: "tb-btn-icon", attr: { "aria-label": "حذف رویداد" } });
        setIcon(delBtn, "trash-2");
        delBtn.addEventListener("click", async () => {
          const next = this.countdowns().filter(c => c.id !== item.id);
          await this.saveCountdowns(next);
          new Notice(`رویداد «${item.title}» حذف شد.`);
          this.render();
        });
      }
    }

    // Add new countdown
    wrap.createDiv({ cls: "ticktick-field-label", text: "افزودن شمارش معکوس جدید" });
    const titleInput = wrap.createEl("input", {
      type: "text",
      cls: "ticktick-title-input",
      placeholder: "عنوان رویداد (مثلاً: ارائه پروژه)"
    });
    titleInput.dir = "rtl";

    const dateMount = wrap.createDiv();
    new JalaliDatePicker(
      dateMount,
      "تاریخ رویداد",
      this.newTargetDate,
      (val: string) => {
        if (val) this.newTargetDate = val;
      },
      { allowClear: false }
    );

    const noteInput = wrap.createEl("input", {
      type: "text",
      cls: "ticktick-title-input",
      placeholder: "یادداشت کوتاه (اختیاری)"
    });
    noteInput.dir = "rtl";

    const actions = this.contentEl.createDiv({ cls: "modal-button-container ticktick-modal-actions-bar ticktick-quadrant-config-actions" });
    actions.createEl("button", { text: "بستن" }).addEventListener("click", () => this.close());
    const addBtn = actions.createEl("button", { text: "افزودن رویداد", cls: "mod-cta" });
    addBtn.addEventListener("click", async () => {
      const title = titleInput.value.trim();
      if (!title || !this.newTargetDate) {
        new Notice("عنوان و تاریخ رویداد را وارد کنید.");
        return;
      }
      const next: CountdownItem[] = [
        ...this.countdowns(),
        {
          id: crypto.randomUUID(),
          title,
          targetDate: this.newTargetDate,
          note: noteInput.value.trim() || undefined,
        }
      ];
      await this.saveCountdowns(next);
      new Notice(`شمارش معکوس «${title}» اضافه شد.`);
      this.render();
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}
