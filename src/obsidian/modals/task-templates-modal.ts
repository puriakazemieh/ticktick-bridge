import { App, Modal, Notice, setIcon } from "obsidian";
import type { TaskDraft, TaskTemplate, TickTickProject } from "../types";

export class TaskTemplatesModal extends Modal {
  constructor(
    app: App,
    private templates: () => TaskTemplate[],
    private saveTemplates: (next: TaskTemplate[]) => Promise<void>,
    private projects: () => TickTickProject[],
    private onUseTemplate: (draft: TaskDraft) => Promise<void>
  ) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("ticktick-modal", "ticktick-quadrant-config-modal");
    this.titleEl.setText("قالب‌های تسک (Task Templates)");
    this.render();
  }

  private render() {
    this.contentEl.empty();
    const scrollBody = this.contentEl.createDiv({ cls: "ticktick-quadrant-config-scroll" });
    const wrap = scrollBody.createDiv({ cls: "ticktick-quadrant-config-form" });

    const list = this.templates();
    const projectMap = new Map(this.projects().map(p => [String(p.id), p.name]));

    if (list.length === 0) {
      wrap.createDiv({
        cls: "ticktick-matrix-empty",
        text: "هنوز قالبی ذخیره نشده است. از فرم پایین یک قالب جدید بسازید."
      });
    } else {
      for (const tpl of list) {
        const card = wrap.createDiv({ cls: "ticktick-template-card" });
        const info = card.createDiv({ cls: "ticktick-template-info" });
        info.createDiv({ cls: "ticktick-template-name", text: tpl.name });
        const metaParts = [tpl.title];
        if (tpl.projectId && projectMap.get(tpl.projectId)) {
          metaParts.push(projectMap.get(tpl.projectId)!);
        }
        if (tpl.tags?.length) {
          metaParts.push(tpl.tags.map(t => `#${t}`).join(" "));
        }
        info.createDiv({ cls: "ticktick-template-meta", text: metaParts.join(" · ") });

        const btns = card.createDiv({ cls: "ticktick-template-actions" });
        const useBtn = btns.createEl("button", { cls: "mod-cta", text: "استفاده" });
        useBtn.addEventListener("click", async () => {
          this.close();
          await this.onUseTemplate({
            title: tpl.title,
            desc: tpl.desc ?? "",
            projectId: tpl.projectId,
            priority: tpl.priority ?? 0,
            tags: tpl.tags ? [...tpl.tags] : [],
            repeatFlag: tpl.repeatFlag ?? null,
          });
        });

        const delBtn = btns.createEl("button", { cls: "tb-btn-icon", attr: { "aria-label": "حذف قالب" } });
        setIcon(delBtn, "trash-2");
        delBtn.addEventListener("click", async () => {
          const next = this.templates().filter(t => t.id !== tpl.id);
          await this.saveTemplates(next);
          new Notice(`قالب «${tpl.name}» حذف شد.`);
          this.render();
        });
      }
    }

    // Add new template form
    wrap.createDiv({ cls: "ticktick-field-label", text: "افزودن قالب جدید" });
    const nameInput = wrap.createEl("input", {
      type: "text",
      cls: "ticktick-title-input",
      placeholder: "نام قالب (مثلاً: مرور هفتگی)"
    });
    nameInput.dir = "rtl";

    const titleInput = wrap.createEl("input", {
      type: "text",
      cls: "ticktick-title-input",
      placeholder: "عنوان پیش‌فرض تسک"
    });
    titleInput.dir = "rtl";

    const projectSelect = wrap.createEl("select", { cls: "ticktick-matrix-project-select ticktick-input-full-width" });
    projectSelect.createEl("option", { value: "", text: "پروژه پیش‌فرض (ورودی)" });
    for (const p of this.projects()) {
      projectSelect.createEl("option", { value: String(p.id), text: p.name });
    }

    const tagsInput = wrap.createEl("input", {
      type: "text",
      cls: "ticktick-title-input",
      placeholder: "برچسب‌ها (با ویرگول جدا کنید، مثلاً: هفتگی, برنامه)"
    });
    tagsInput.dir = "rtl";

    const prioSelect = wrap.createEl("select", { cls: "ticktick-matrix-project-select ticktick-input-full-width" });
    for (const [val, label] of [
      ["0", "اولویت: عادی"],
      ["1", "اولویت: کم"],
      ["3", "اولویت: متوسط"],
      ["5", "اولویت: فوری"],
    ]) {
      prioSelect.createEl("option", { value: val, text: label });
    }

    const actions = this.contentEl.createDiv({ cls: "modal-button-container ticktick-modal-actions-bar ticktick-quadrant-config-actions" });
    actions.createEl("button", { text: "بستن" }).addEventListener("click", () => this.close());

    const saveBtn = actions.createEl("button", { text: "ذخیره قالب جدید", cls: "mod-cta" });
    saveBtn.addEventListener("click", async () => {
      const name = nameInput.value.trim();
      const title = titleInput.value.trim() || name;
      if (!name) {
        new Notice("نام قالب را وارد کنید.");
        nameInput.focus();
        return;
      }
      const tags = tagsInput.value
        .split(/[،,]/)
        .map(s => s.trim().replace(/^[#＃]/, ""))
        .filter(Boolean);
      const next: TaskTemplate[] = [
        ...this.templates(),
        {
          id: crypto.randomUUID(),
          name,
          title,
          projectId: projectSelect.value || undefined,
          priority: Number(prioSelect.value || 0),
          tags,
        }
      ];
      await this.saveTemplates(next);
      new Notice(`قالب «${name}» ذخیره شد.`);
      this.render();
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}
