import { Modal, setIcon, Notice, Menu } from "obsidian";
import {
  QUADRANTS,
  QUADRANT_IDS,
  partitionEisenhowerMatrix,
  computeQuadrantDropMutation
} from "../core/eisenhower-matrix.js";
import { matchesTaskFilter } from "../core/task-filter.js";
import { todayInZone, toDateKey } from "../core/date.js";
import { shiftCalendarDay } from "../core/calendar-range.js";
import { formatPersianDate } from "../core/persian-date.js";
import { taskPriority } from "./task-priority";
import { bulkSelectionStore } from "./selection-store";
import { BulkActionBar } from "./bulk-action-bar";
import { TaskDetailsModal } from "./task-details-modal";
import { formatTaskEstimate } from "../core/task-hierarchy.js";
import { cleanTaskTitle } from "./helpers";
import { renderTaskCard } from "./components/task-card-element";
import type { TickTickTask, TickTickProject, EisenhowerQuadrantConfig, TaskFilterState } from "./types";

type QuadrantId = "q1" | "q2" | "q3" | "q4";

export interface EisenhowerMatrixHost {
  app: any;
  timeZone: string;
  tasks: () => TickTickTask[];
  projects: () => Promise<TickTickProject[]> | TickTickProject[];
  savedAt: () => string;
  refresh: () => Promise<void>;
  updateTask: (mutation: Partial<TickTickTask>) => Promise<any>;
  createTask?: (initial: Partial<TickTickTask>) => Promise<any>;
  deleteTask?: (task: TickTickTask) => Promise<any>;
  complete: (task: TickTickTask) => Promise<any>;
  load: (task: TickTickTask) => Promise<TickTickTask | undefined>;
  edit: (task: TickTickTask) => Promise<any>;
  executeBulkOperation?: (taskIds: string[], op: string, params: any) => Promise<any>;
  quadrantConfigs?: () => Partial<Record<QuadrantId, EisenhowerQuadrantConfig>>;
  saveQuadrantConfigs?: (configs: Partial<Record<QuadrantId, EisenhowerQuadrantConfig>>) => Promise<void>;
}

class QuadrantConfigModal extends Modal {
  private title: string;
  private subtitle: string;
  private filterMode: "default" | "custom";
  private selectedProjects: Set<string>;
  private selectedTags: Set<string>;
  private selectedPriorities: Set<number>;
  private statusMode: "open" | "completed" | "all";
  private searchText: string;

  constructor(
    app: any,
    private qid: QuadrantId,
    private projects: TickTickProject[],
    private availableTags: string[],
    private initial: EisenhowerQuadrantConfig | undefined,
    private onSave: (config: EisenhowerQuadrantConfig | null) => Promise<void>
  ) {
    super(app);
    const meta = QUADRANTS[qid];
    this.title = initial?.title ?? meta.title;
    this.subtitle = initial?.subtitle ?? meta.subtitle;
    this.filterMode = initial?.filterMode === "custom" ? "custom" : "default";
    this.selectedProjects = new Set(initial?.filter?.projects ?? []);
    this.selectedTags = new Set(initial?.filter?.tags ?? []);
    this.selectedPriorities = new Set(initial?.filter?.priorities ?? []);
    const statuses = initial?.filter?.statuses ?? [0];
    this.statusMode = statuses.length === 0
      ? "all"
      : statuses.includes(2) && !statuses.includes(0)
        ? "completed"
        : "open";
    this.searchText = initial?.filter?.searchText ?? "";
  }

  onOpen() {
    this.modalEl.addClass("ticktick-modal", "ticktick-quadrant-config-modal");
    this.titleEl.setText(`تنظیمات و فیلتر ${this.qid.toUpperCase()}`);
    this.renderForm();
  }

  private renderForm() {
    const prevScroll = this.contentEl.querySelector<HTMLElement>(".ticktick-quadrant-config-scroll")?.scrollTop ?? 0;
    this.contentEl.empty();
    const meta = QUADRANTS[this.qid];
    const scrollBody = this.contentEl.createDiv({ cls: "ticktick-quadrant-config-scroll" });
    const form = scrollBody.createDiv({ cls: "ticktick-quadrant-config-form" });

    // Title
    const titleGroup = form.createDiv({ cls: "ticktick-form-group" });
    titleGroup.createDiv({ cls: "ticktick-field-label", text: "عنوان ستون" });
    const titleInput = titleGroup.createEl("input", {
      type: "text",
      cls: "ticktick-title-input",
      value: this.title,
      placeholder: meta.title
    });
    titleInput.dir = "rtl";
    titleInput.addEventListener("input", () => { this.title = titleInput.value; });

    // Subtitle
    const subGroup = form.createDiv({ cls: "ticktick-form-group" });
    subGroup.createDiv({ cls: "ticktick-field-label", text: "توضیح کوتاه" });
    const subInput = subGroup.createEl("input", {
      type: "text",
      cls: "ticktick-title-input",
      value: this.subtitle,
      placeholder: meta.subtitle
    });
    subInput.dir = "rtl";
    subInput.addEventListener("input", () => { this.subtitle = subInput.value; });

    // Filter Mode
    const modeGroup = form.createDiv({ cls: "ticktick-form-group" });
    modeGroup.createDiv({ cls: "ticktick-field-label", text: "منطق نمایش تسک‌ها" });
    const modeRow = modeGroup.createDiv({ cls: "ticktick-quadrant-mode-row" });
    const defaultBtn = modeRow.createEl("button", {
      cls: `ticktick-weekday-pill ${this.filterMode === "default" ? "is-selected" : ""}`,
      text: "پیش‌فرض آیزنهاور",
      attr: { type: "button" }
    });
    const customBtn = modeRow.createEl("button", {
      cls: `ticktick-weekday-pill ${this.filterMode === "custom" ? "is-selected" : ""}`,
      text: "فیلتر سفارشی (مثل لیست هوشمند)",
      attr: { type: "button" }
    });
    defaultBtn.addEventListener("click", () => {
      this.filterMode = "default";
      this.renderForm();
    });
    customBtn.addEventListener("click", () => {
      this.filterMode = "custom";
      this.renderForm();
    });

    if (this.filterMode === "custom") {
      // Search Text
      const searchGroup = form.createDiv({ cls: "ticktick-form-group" });
      searchGroup.createDiv({ cls: "ticktick-field-label", text: "متن جست‌وجو (اختیاری)" });
      const searchInput = searchGroup.createEl("input", {
        type: "search",
        cls: "ticktick-matrix-search-input ticktick-input-full-width",
        value: this.searchText,
        placeholder: "مثلاً: فین‌ترک یا کلمهٔ کلیدی..."
      });
      searchInput.dir = "rtl";
      searchInput.addEventListener("input", () => { this.searchText = searchInput.value; });

      // Status
      const statusGroup = form.createDiv({ cls: "ticktick-form-group" });
      statusGroup.createDiv({ cls: "ticktick-field-label", text: "وضعیت تسک‌ها" });
      const statusRow = statusGroup.createDiv({ cls: "ticktick-quadrant-mode-row" });
      for (const [val, label] of [
        ["open", "فقط باز"],
        ["completed", "تکمیل‌شده"],
        ["all", "همه"],
      ] as Array<["open" | "completed" | "all", string]>) {
        const btn = statusRow.createEl("button", {
          cls: `ticktick-weekday-pill ${this.statusMode === val ? "is-selected" : ""}`,
          text: label,
          attr: { type: "button" }
        });
        btn.addEventListener("click", () => {
          this.statusMode = val;
          this.renderForm();
        });
      }

      // Priorities
      const prioGroup = form.createDiv({ cls: "ticktick-form-group" });
      prioGroup.createDiv({ cls: "ticktick-field-label", text: "اولویت‌ها (خالی = همه)" });
      const prioRow = prioGroup.createDiv({ cls: "ticktick-quadrant-mode-row" });
      for (const [val, label] of [
        [5, "فوری"],
        [3, "متوسط"],
        [1, "کم"],
        [0, "عادی"],
      ] as Array<[number, string]>) {
        const btn = prioRow.createEl("button", {
          cls: `ticktick-weekday-pill ${this.selectedPriorities.has(val) ? "is-selected" : ""}`,
          text: label,
          attr: { type: "button" }
        });
        btn.addEventListener("click", () => {
          if (this.selectedPriorities.has(val)) this.selectedPriorities.delete(val);
          else this.selectedPriorities.add(val);
          this.renderForm();
        });
      }

      // Projects
      if (this.projects.length > 0) {
        const projGroup = form.createDiv({ cls: "ticktick-form-group" });
        projGroup.createDiv({ cls: "ticktick-field-label", text: "پروژه‌ها (خالی = همه)" });
        const projRow = projGroup.createDiv({ cls: "ticktick-quadrant-chips-scroll" });
        for (const p of this.projects) {
          const pid = String(p.id);
          const btn = projRow.createEl("button", {
            cls: `ticktick-weekday-pill ${this.selectedProjects.has(pid) ? "is-selected" : ""}`,
            text: p.name,
            attr: { type: "button" }
          });
          btn.addEventListener("click", () => {
            if (this.selectedProjects.has(pid)) this.selectedProjects.delete(pid);
            else this.selectedProjects.add(pid);
            this.renderForm();
          });
        }
      }

      // Tags
      if (this.availableTags.length > 0) {
        const tagGroup = form.createDiv({ cls: "ticktick-form-group" });
        tagGroup.createDiv({ cls: "ticktick-field-label", text: "برچسب‌ها (خالی = همه)" });
        const tagRow = tagGroup.createDiv({ cls: "ticktick-quadrant-chips-scroll" });
        for (const tag of this.availableTags) {
          const btn = tagRow.createEl("button", {
            cls: `ticktick-weekday-pill ${this.selectedTags.has(tag) ? "is-selected" : ""}`,
            text: `#${tag}`,
            attr: { type: "button" }
          });
          btn.addEventListener("click", () => {
            if (this.selectedTags.has(tag)) this.selectedTags.delete(tag);
            else this.selectedTags.add(tag);
            this.renderForm();
          });
        }
      }
    }

    const actions = this.contentEl.createDiv({ cls: "modal-button-container ticktick-modal-actions-bar ticktick-quadrant-config-actions" });
    const resetBtn = actions.createEl("button", { text: "بازنشانی به پیش‌فرض", cls: "mod-warning" });
    resetBtn.addEventListener("click", async () => {
      await this.onSave(null);
      this.close();
    });

    actions.createEl("button", { text: "انصراف" }).addEventListener("click", () => this.close());

    const saveBtn = actions.createEl("button", { text: "ذخیره فیلتر ستون", cls: "mod-cta" });
    saveBtn.addEventListener("click", async () => {
      const filter: TaskFilterState = {
        projects: [...this.selectedProjects],
        tags: [...this.selectedTags],
        priorities: [...this.selectedPriorities],
        statuses: this.statusMode === "all" ? [] : this.statusMode === "completed" ? [2] : [0],
        dateRange: null,
        searchText: this.searchText.trim(),
        grouping: "none",
        sort: "ticktick"
      };
      await this.onSave({
        title: this.title.trim() || meta.title,
        subtitle: this.subtitle.trim() || meta.subtitle,
        filterMode: this.filterMode,
        filter: this.filterMode === "custom" ? filter : undefined
      });
      this.close();
    });

    if (prevScroll > 0) {
      scrollBody.scrollTop = prevScroll;
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

export class EisenhowerMatrix {
  private searchFilter = "";
  private selectedProjectId = "";
  private bulkActionBar: BulkActionBar | null = null;
  private unsubscribeSelection: (() => void) | null = null;
  private isMutating = false;

  constructor(private element: HTMLElement, private host: EisenhowerMatrixHost) {
    this.element.addClass("ticktick-matrix-root");

    this.unsubscribeSelection = bulkSelectionStore.subscribe(() => {
      this.updateSelectionClasses();
    });
  }

  destroy() {
    this.unsubscribeSelection?.();
    this.unsubscribeSelection = null;
    this.bulkActionBar?.destroy();
    this.bulkActionBar = null;
    this.element.empty();
  }

  async render() {
    this.element.empty();

    const today = todayInZone(this.host.timeZone);
    let allTasks = this.host.tasks();

    // Apply project filter
    if (this.selectedProjectId) {
      allTasks = allTasks.filter(t => String(t.projectId) === this.selectedProjectId);
    }

    // Apply search filter
    if (this.searchFilter.trim()) {
      const q = this.searchFilter.trim().toLowerCase();
      allTasks = allTasks.filter(t => {
        const title = String(t.title ?? "").toLowerCase();
        const desc = String(t.content ?? "").toLowerCase();
        const tags = Array.isArray(t.tags) ? t.tags.join(" ").toLowerCase() : "";
        return title.includes(q) || desc.includes(q) || tags.includes(q);
      });
    }

    const matrixData = partitionEisenhowerMatrix(allTasks, {
      today,
      timeZone: this.host.timeZone
    });

    // 1. Header Toolbar
    const toolbar = this.element.createDiv({ cls: "ticktick-matrix-toolbar" });
    const titleGroup = toolbar.createDiv({ cls: "ticktick-matrix-toolbar-title-group" });
    const title = titleGroup.createDiv({ cls: "ticktick-matrix-toolbar-title" });
    const iconEl = title.createSpan();
    setIcon(iconEl, "grid");
    title.createSpan({ text: "ماتریس تصمیم‌گیری آیزنهاور" });

    const totalPill = titleGroup.createSpan({ cls: "ticktick-matrix-total-pill" });
    totalPill.setText(`${matrixData.counts.totalOpen} تسک فعال`);

    const controls = toolbar.createDiv({ cls: "ticktick-matrix-toolbar-controls" });

    // Search Input
    const searchInput = controls.createEl("input", {
      type: "search",
      cls: "ticktick-matrix-search-input",
      placeholder: "جستجو در ماتریس…"
    });
    searchInput.value = this.searchFilter;
    searchInput.addEventListener("input", () => {
      this.searchFilter = searchInput.value;
      void this.render();
    });

    // Project Dropdown
    const projectSelect = controls.createEl("select", { cls: "ticktick-matrix-project-select" });
    const defaultOpt = projectSelect.createEl("option", { text: "همهٔ پروژه‌ها", value: "" });
    defaultOpt.selected = !this.selectedProjectId;

    Promise.resolve(this.host.projects()).then(projects => {
      if (Array.isArray(projects)) {
        for (const proj of projects) {
          const opt = projectSelect.createEl("option", { text: proj.name, value: String(proj.id) });
          if (String(proj.id) === this.selectedProjectId) opt.selected = true;
        }
      }
    });

    projectSelect.addEventListener("change", () => {
      this.selectedProjectId = projectSelect.value;
      void this.render();
    });

    // Resolve projects list once for card chips and quadrant editor
    const rawProjects = await Promise.resolve(this.host.projects());
    const projects = Array.isArray(rawProjects) ? rawProjects : [];
    const projectMap = new Map(projects.map(p => [String(p.id), p]));
    const quadrantConfigs = this.host.quadrantConfigs ? this.host.quadrantConfigs() : {};

    const resolveQuadrantTasks = (qid: QuadrantId, defaultTasks: TickTickTask[]): TickTickTask[] => {
      const cfg = quadrantConfigs[qid];
      if (cfg?.filterMode === "custom" && cfg.filter) {
        return allTasks.filter(t => matchesTaskFilter(t, cfg.filter, { timeZone: this.host.timeZone }));
      }
      return defaultTasks;
    };

    // 2. 2x2 Matrix Grid
    const grid = this.element.createDiv({ cls: "ticktick-matrix-grid" });

    // Render Quadrants in order: Q1, Q2, Q3, Q4
    this.renderQuadrant(grid, "q1", resolveQuadrantTasks("q1", matrixData.q1), today, projects, projectMap, quadrantConfigs.q1);
    this.renderQuadrant(grid, "q2", resolveQuadrantTasks("q2", matrixData.q2), today, projects, projectMap, quadrantConfigs.q2);
    this.renderQuadrant(grid, "q3", resolveQuadrantTasks("q3", matrixData.q3), today, projects, projectMap, quadrantConfigs.q3);
    this.renderQuadrant(grid, "q4", resolveQuadrantTasks("q4", matrixData.q4), today, projects, projectMap, quadrantConfigs.q4);

    // 3. Mount Bulk Action Bar
    if (this.host.executeBulkOperation) {
      this.bulkActionBar = new BulkActionBar(this.element, {
        app: this.host.app,
        timeZone: this.host.timeZone,
        tasks: () => this.host.tasks(),
        projects: () => this.host.projects(),
        executeBulkOperation: this.host.executeBulkOperation,
        onChanged: async () => {
          await this.render();
        }
      });
      await this.bulkActionBar.render();
    }

    this.updateSelectionClasses();
  }

  private renderQuadrant(
    grid: HTMLElement,
    qid: QuadrantId,
    tasks: TickTickTask[],
    today: string,
    projects: TickTickProject[],
    projectMap: Map<string, TickTickProject>,
    config?: EisenhowerQuadrantConfig
  ) {
    const meta = QUADRANTS[qid];
    const quad = grid.createDiv({ cls: `ticktick-matrix-quadrant is-${qid}` });
    quad.dataset.quadrantId = qid;

    // Header
    const header = quad.createDiv({ cls: "ticktick-matrix-quadrant-header" });
    const titleGroup = header.createDiv({ cls: "ticktick-matrix-quadrant-title-group" });

    const badge = titleGroup.createSpan({ cls: "ticktick-matrix-quadrant-badge" });
    badge.setText(qid.toUpperCase());

    const namesDiv = titleGroup.createDiv();
    const nameEl = namesDiv.createDiv({ cls: "ticktick-matrix-quadrant-name" });
    nameEl.setText(config?.title || meta.title);
    const descEl = namesDiv.createDiv({ cls: "ticktick-matrix-quadrant-desc" });
    descEl.setText(config?.subtitle || meta.subtitle);
    if (config?.filterMode === "custom") {
      descEl.createSpan({ cls: "ticktick-matrix-custom-chip", text: "فیلتر سفارشی" });
    }

    const actions = header.createDiv({ cls: "ticktick-matrix-quadrant-actions" });
    const countBadge = actions.createSpan({ cls: "ticktick-matrix-count-badge" });
    countBadge.setText(String(tasks.length));

    const editFilterBtn = actions.createEl("button", {
      cls: "ticktick-matrix-quadrant-edit-btn",
      attr: {
        type: "button",
        "aria-label": `ویرایش فیلتر ${config?.title || meta.shortName}`,
        title: "ویرایش عنوان و فیلترهای این ستون"
      }
    });
    setIcon(editFilterBtn, "sliders-horizontal");
    editFilterBtn.addEventListener("click", e => {
      e.stopPropagation();
      const allTags = [...new Set(this.host.tasks().flatMap(t => Array.isArray(t.tags) ? t.tags : []).map(t => String(t).replace(/^[#＃]/, "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "fa"));
      new QuadrantConfigModal(this.host.app, qid, projects, allTags, config, async (nextCfg) => {
        const currentAll = { ...(this.host.quadrantConfigs ? this.host.quadrantConfigs() : {}) };
        if (nextCfg) currentAll[qid] = nextCfg;
        else delete currentAll[qid];
        if (this.host.saveQuadrantConfigs) {
          await this.host.saveQuadrantConfigs(currentAll);
        }
        new Notice(nextCfg ? `فیلتر ستون ${qid.toUpperCase()} ذخیره شد.` : `ستون ${qid.toUpperCase()} به حالت پیش‌فرض بازنشانی شد.`);
        await this.render();
      }).open();
    });

    const addBtn = actions.createEl("button", {
      cls: "ticktick-matrix-quadrant-add-btn",
      attr: { "aria-label": `افزودن تسک به ${meta.shortName}`, title: `افزودن تسک به ${meta.shortName}` }
    });
    setIcon(addBtn, "plus");
    addBtn.addEventListener("click", e => {
      e.stopPropagation();
      void this.promptAddTask(qid, today, config);
    });

    // Task List Container
    const list = quad.createDiv({ cls: "ticktick-matrix-task-list" });

    // Drag-over handlers on quadrant
    quad.addEventListener("dragover", e => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "move";
      }
      quad.addClass("is-drag-over");
    });

    quad.addEventListener("dragleave", e => {
      const rect = quad.getBoundingClientRect();
      if (
        e.clientX < rect.left ||
        e.clientX >= rect.right ||
        e.clientY < rect.top ||
        e.clientY >= rect.bottom
      ) {
        quad.removeClass("is-drag-over");
      }
    });

    quad.addEventListener("drop", async e => {
      e.preventDefault();
      quad.removeClass("is-drag-over");
      const taskId = e.dataTransfer?.getData("application/x-ticktick-task-id") || e.dataTransfer?.getData("text/plain");
      if (!taskId) return;
      await this.handleDropOnQuadrant(taskId, qid, today);
    });

    if (tasks.length === 0) {
      const empty = list.createDiv({ cls: "ticktick-matrix-empty" });
      empty.setText("تسکی در این بخش نیست");
      return;
    }

    for (const task of tasks) {
      const proj = projectMap.get(String(task.projectId));
      this.renderTaskCard(list, task, qid, proj);
    }
  }

  private renderTaskCard(
    list: HTMLElement,
    task: TickTickTask,
    qid: string,
    project?: TickTickProject
  ) {
    const card = renderTaskCard(list, {
      task,
      timeZone: this.host.timeZone,
      projectColor: project?.color ?? task.projectColor,
      projectName: project?.name ?? task.projectName,
      showProjectPill: true,
      movable: true,
      dragType: "application/x-ticktick-task-id",
      variant: "board",
      onComplete: async (t) => {
        try {
          await this.host.complete(t);
          new Notice(`تسک «${cleanTaskTitle(t.title)}» تکمیل شد.`);
          await this.render();
        } catch (err) {
          new Notice(err instanceof Error ? err.message : "تکمیل تسک ناموفق بود.");
        }
      },
      onOpenDetails: (t) => {
        new TaskDetailsModal(this.host.app, t, {
          edit: this.host.edit,
          load: this.host.load,
          complete: async () => {
            await this.host.complete(t);
            await this.render();
          },
          updateTask: (m) => this.host.updateTask(m),
          deleteTask: this.host.deleteTask ? (task) => this.host.deleteTask!(task) : undefined,
          createTask: this.host.createTask ? (d) => this.host.createTask!(d) : undefined,
          allTasks: () => this.host.tasks(),
          changed: async () => {
            await this.render();
          }
        }).open();
      },
      onToggleBulkSelect: (id) => {
        bulkSelectionStore.toggle(id);
      }
    });

    card.addClass("ticktick-matrix-card");
    card.dataset.quadrant = qid;
    card.addEventListener("dragstart", e => {
      e.dataTransfer?.setData("text/plain", String(task.id));
      e.dataTransfer?.setData("application/x-ticktick-task-id", String(task.id));
    });
  }

  private async handleDropOnQuadrant(
    taskId: string,
    targetQuadrant: "q1" | "q2" | "q3" | "q4",
    today: string
  ) {
    if (this.isMutating) return;
    this.isMutating = true;

    try {
      const allTasks = this.host.tasks();
      const taskMap = new Map(allTasks.map(t => [String(t.id), t]));
      const draggedTask = taskMap.get(taskId);
      if (!draggedTask) return;

      const selected = bulkSelectionStore.getSelection();
      const isSelected = selected.includes(taskId);
      const targetTasks = (isSelected && selected.length > 1)
        ? selected.map(id => taskMap.get(id)).filter(Boolean) as TickTickTask[]
        : [draggedTask];

      for (const t of targetTasks) {
        const mutation = computeQuadrantDropMutation(t, targetQuadrant, today, this.host.timeZone);
        if (mutation) {
          await this.host.updateTask(mutation);
        }
      }

      const qMeta = QUADRANTS[targetQuadrant];
      if (targetTasks.length > 1) {
        new Notice(`${targetTasks.length} تسک به بخش «${qMeta.shortName}» منتقل شدند.`);
        bulkSelectionStore.clear();
      } else {
        new Notice(`تسک «${cleanTaskTitle(draggedTask.title)}» به «${qMeta.shortName}» منتقل شد.`);
      }

      await this.render();
    } catch (err) {
      new Notice(err instanceof Error ? err.message : "انتقال تسک ناموفق بود.");
    } finally {
      this.isMutating = false;
    }
  }

  private async promptAddTask(qid: QuadrantId, today: string, config?: EisenhowerQuadrantConfig) {
    if (!this.host.createTask) {
      new Notice("افزودن تسک در این محیط پشتیبانی نمی‌شود.");
      return;
    }

    let initial: Partial<TickTickTask> = {};
    if (config?.filterMode === "custom" && config.filter) {
      if (config.filter.projects?.length === 1) initial.projectId = config.filter.projects[0];
      if (config.filter.tags?.length) initial.tags = [...config.filter.tags];
      if (config.filter.priorities?.length === 1) initial.priority = config.filter.priorities[0];
    } else {
      switch (qid) {
        case "q1":
          initial = { priority: 5, dueDate: today };
          break;
        case "q2":
          initial = { priority: 5, dueDate: shiftCalendarDay(today, 3) };
          break;
        case "q3":
          initial = { priority: 1, dueDate: today };
          break;
        case "q4":
          initial = { priority: 0 };
          break;
      }
    }

    try {
      await this.host.createTask(initial);
      await this.render();
    } catch (err) {
      new Notice(err instanceof Error ? err.message : "ایجاد تسک ناموفق بود.");
    }
  }

  private updateSelectionClasses() {
    const selected = new Set(bulkSelectionStore.getSelection());
    const cards = this.element.querySelectorAll<HTMLElement>(".ticktick-matrix-card");
    cards.forEach(card => {
      const tid = card.dataset.taskId;
      if (tid && selected.has(tid)) {
        card.addClass("is-selected");
      } else {
        card.removeClass("is-selected");
      }
    });
  }
}
