import { Menu, setIcon, Notice } from "obsidian";
import {
  daysBetween,
  taskTimelineRange,
  computeTimelineBounds,
  generateTimelineGrid,
  packTimelineLanes,
  computeBarGridPlacement,
  getTimelineTaskTone,
  shiftTimelineEndpoints,
  partitionTimelineTasks
} from "../core/timeline.js";
import { toDateKey, todayInZone } from "../core/date.js";
import { shiftCalendarDay } from "../core/calendar-range.js";
import { formatPersianDate } from "../core/persian-date.js";
import { FilterBar, type FilterBarHost } from "./filter-bar";
import { taskPriority } from "./task-priority";
import { TaskDetailsModal } from "./task-details-modal";
import { bulkSelectionStore } from "./selection-store";
import { BulkActionBar } from "./bulk-action-bar";
import { cleanTaskTitle } from "./helpers";
import type { TickTickTask, TickTickProject, SavedView, TaskFilterState } from "./types";

export type TimelineZoom = "day" | "week" | "month";
export type TimelineColorMode = "project" | "tag" | "priority" | "uniform";
export type TimelineRangePreset = "3m" | "6m" | "1y" | "all";

export interface TimelineHost {
  app: any;
  timeZone: string;
  firstWeekday: number;
  tasks: () => TickTickTask[];
  projects: () => Promise<TickTickProject[]> | TickTickProject[];
  refresh: () => Promise<void>;
  rescheduleRange: (task: TickTickTask, newStart: string | null, newDue: string | null) => Promise<TickTickTask>;
  complete: (task: TickTickTask) => Promise<any>;
  edit: (task: TickTickTask) => Promise<any>;
  load: (task: TickTickTask) => Promise<TickTickTask | undefined>;
  showCompleted: () => boolean;
  savedViews?: () => SavedView[];
  saveSavedViews?: (views: SavedView[]) => Promise<void>;
  executeBulkOperation?: (taskIds: string[], op: string, params: any) => Promise<any>;
}

export class ProjectTimeline {
  private zoom: TimelineZoom = "day";
  private colorMode: TimelineColorMode = "project";
  private rangePreset: TimelineRangePreset = "1y";
  private showBacklog = false;
  private filterState: TaskFilterState = {
    projects: [],
    tags: [],
    statuses: [],
    priorities: [],
    dateRange: null,
    searchText: "",
    grouping: "none",
    sort: "ticktick"
  };

  private windowStart: string | null = null;
  private windowEnd: string | null = null;
  private filterBarInstance: FilterBar | null = null;
  private scrollAreaEl: HTMLElement | null = null;
  private backlogListEl: HTMLElement | null = null;
  private savedScrollLeft: number | null = null;
  private savedBacklogScrollTop = 0;
  private hasInitialScrolled = false;
  private isProgrammaticScroll = false;
  private lastRenderSignature = "";

  // Backlog panel internal filter state
  private backlogSearch = "";
  private backlogTab: "all" | "point" | "unscheduled" = "all";

  // Active drag state
  private activeDrag: {
    task: TickTickTask;
    edge: "both" | "start" | "due";
    startX: number;
    initialStart: string | null;
    initialDue: string | null;
    deltaDays: number;
    previewEl: HTMLElement | null;
    barEl: HTMLElement;
  } | null = null;

  private wasDraggedRecently = false;
  private bulkActionBar: BulkActionBar | null = null;

  constructor(private element: HTMLElement, private host: TimelineHost) {}

  private computeRenderSignature(tasks: TickTickTask[]): string {
    const tasksSig = tasks.map(t => `${t.id}:${t.status}:${t.startDate ?? ""}:${t.dueDate ?? ""}:${t.title ?? ""}:${t.priority ?? 0}`).join(";");
    const filterSig = JSON.stringify(this.filterState);
    return `${tasksSig}|${filterSig}|${this.zoom}|${this.colorMode}|${this.rangePreset}|${this.showBacklog}|${this.windowStart ?? ""}|${this.windowEnd ?? ""}`;
  }

  async render(force = false) {
    const allTasks = this.host.tasks();
    const rawProjects = await this.host.projects();
    const projects = Array.isArray(rawProjects) ? rawProjects : [];

    const currentSig = this.computeRenderSignature(allTasks);
    if (!force && this.lastRenderSignature === currentSig && this.element.childElementCount > 0) {
      // Data and state haven't changed! Prevent unnecessary DOM rebuilding and avoid resetting scroll.
      return;
    }
    this.lastRenderSignature = currentSig;

    // Capture latest scroll positions before DOM teardown
    if (this.scrollAreaEl) {
      this.savedScrollLeft = this.scrollAreaEl.scrollLeft;
    }
    if (this.backlogListEl) {
      this.savedBacklogScrollTop = this.backlogListEl.scrollTop;
    }

    this.element.empty();
    this.element.addClass("ticktick-timeline-workspace");

    const projectMap = new Map(projects.map(p => [String(p.id), p]));

    // Attach project names and colors to tasks
    const enrichedTasks = allTasks.map(t => {
      const proj = projectMap.get(String(t.projectId));
      return {
        ...t,
        projectName: proj?.name ?? t.projectName,
        projectColor: proj?.color ?? t.projectColor
      };
    });

    const partitioned = partitionTimelineTasks(enrichedTasks, this.filterState, {
      timeZone: this.host.timeZone,
      showCompleted: this.host.showCompleted()
    });

    // Ensure focused window bounds around today for current range preset
    this.ensureWindowBounds(partitioned.rangeTasks);

    // Row 2: Top Modes & Navigation Toolbar (Cleaned up: sync, backlog, and color removed)
    this.renderToolbar();

    // Row 3: Filter Bar with Custom Actions embedded right in the search section!
    const totalBacklogCount = partitioned.backlogTasks.length + partitioned.pointTasks.length;
    this.renderFilterBar(projects, enrichedTasks, totalBacklogCount);

    // Main Body: Timeline Canvas + Side-by-Side Backlog Drawer
    const bodyContainer = this.element.createDiv({ cls: "ticktick-timeline-body" });
    const canvas = bodyContainer.createDiv({ cls: "ticktick-timeline-canvas" });
    this.renderTimelineGrid(canvas, partitioned.rangeTasks, projectMap);

    // Side Backlog Panel (Does not obscure timeline tasks)
    if (this.showBacklog) {
      this.renderBacklogPanel(bodyContainer, partitioned.pointTasks, partitioned.backlogTasks, projectMap);
    }

    // Floating Bulk Action Bar
    this.bulkActionBar ??= new BulkActionBar(this.element, {
      app: this.host.app,
      timeZone: this.host.timeZone,
      tasks: () => this.host.tasks(),
      projects: () => this.host.projects(),
      executeBulkOperation: async (ids, op, params) => this.host.executeBulkOperation ? this.host.executeBulkOperation(ids, op, params) : null,
      onChanged: async () => {
        await this.host.refresh();
        await this.render(true);
      }
    });
    void this.bulkActionBar.render();
  }

  private ensureWindowBounds(rangeItems: Array<{ task: TickTickTask; range: { start: string; end: string } }> = []) {
    if (this.windowStart && this.windowEnd) return;
    const today = todayInZone(this.host.timeZone);
    if (this.rangePreset === "3m") {
      this.windowStart = shiftCalendarDay(today, -14);
      this.windowEnd = shiftCalendarDay(today, 90);
      return;
    }
    if (this.rangePreset === "6m") {
      this.windowStart = shiftCalendarDay(today, -30);
      this.windowEnd = shiftCalendarDay(today, 180);
      return;
    }
    if (this.rangePreset === "all") {
      let minStart = shiftCalendarDay(today, -30);
      let maxEnd = shiftCalendarDay(today, 365);
      for (const item of rangeItems) {
        if (item.range.start < minStart) minStart = item.range.start;
        if (item.range.end > maxEnd) maxEnd = item.range.end;
      }
      this.windowStart = shiftCalendarDay(minStart, -7);
      this.windowEnd = shiftCalendarDay(maxEnd, 14);
      return;
    }
    // Default ("1y"): show at least one full year ahead
    this.windowStart = shiftCalendarDay(today, -30);
    this.windowEnd = shiftCalendarDay(today, 365);
  }

  private shiftWindow(direction: number) {
    if (!this.windowStart || !this.windowEnd) return;
    const amount = this.zoom === "month" ? direction * 90 : this.zoom === "week" ? direction * 28 : direction * 14;
    this.windowStart = shiftCalendarDay(this.windowStart, amount);
    this.windowEnd = shiftCalendarDay(this.windowEnd, amount);
    this.savedScrollLeft = null;
    void this.render(true);
  }

  private renderToolbar() {
    const toolbar = this.element.createDiv({ cls: "ticktick-planner-controls ticktick-timeline-toolbar" });

    // 1. Mode Segmented Control (Unified with PlanningCalendar)
    const modesContainer = toolbar.createDiv({ cls: "ticktick-planner-modes" });
    for (const [mode, label, icon] of [
      ["day", "روز", "calendar"],
      ["week", "هفته", "calendar-days"],
      ["month", "ماه", "calendar-range"]
    ] as Array<[TimelineZoom, string, string]>) {
      const button = modesContainer.createEl("button", {
        cls: `ticktick-planner-mode-btn ${this.zoom === mode ? "is-active" : ""}`,
        attr: { type: "button" }
      });
      const iconSpan = button.createSpan({ cls: "ticktick-mode-icon" });
      setIcon(iconSpan, icon);
      button.createSpan({ text: label });
      button.addEventListener("click", () => {
        if (this.zoom !== mode) {
          this.zoom = mode;
          this.windowStart = null;
          this.windowEnd = null;
          this.savedScrollLeft = null;
          this.hasInitialScrolled = false;
          void this.render(true);
        }
      });
    }

    // 2. Date Navigation Controls (‹, امروز, ›, Date Title)
    const nav = toolbar.createDiv({ cls: "ticktick-planner-nav" });

    const prevBtn = nav.createEl("button", {
      cls: "ticktick-nav-btn mod-icon",
      text: "‹",
      attr: { type: "button", "aria-label": "دورهٔ قبل" }
    });
    prevBtn.addEventListener("click", () => this.shiftWindow(-1));

    const todayBtn = nav.createEl("button", {
      cls: "ticktick-nav-today-btn",
      text: "امروز",
      attr: { type: "button" }
    });
    todayBtn.addEventListener("click", () => {
      this.windowStart = null;
      this.windowEnd = null;
      this.savedScrollLeft = null;
      this.hasInitialScrolled = false;
      void this.render(true);
    });

    const nextBtn = nav.createEl("button", {
      cls: "ticktick-nav-btn mod-icon",
      text: "›",
      attr: { type: "button", "aria-label": "دورهٔ بعد" }
    });
    nextBtn.addEventListener("click", () => this.shiftWindow(1));

    const titleDiv = nav.createDiv({ cls: "ticktick-planner-date-title" });
    if (this.windowStart && this.windowEnd) {
      titleDiv.setText(`${formatPersianDate(this.windowStart, this.host.timeZone)} تا ${formatPersianDate(this.windowEnd, this.host.timeZone)}`);
    }

    // 3. Configurable Range Preset Selector
    const rangeLabels: Record<TimelineRangePreset, string> = {
      "3m": "بازه: ۳ ماه آینده",
      "6m": "بازه: ۶ ماه آینده",
      "1y": "بازه: ۱ سال آینده",
      "all": "بازه: همهٔ تسک‌ها"
    };
    const rangeBtn = nav.createDiv({
      cls: "ticktick-filter-select-wrapper",
      attr: { role: "button", tabindex: "0", "aria-label": "انتخاب بازهٔ زمانی تایم‌لاین" }
    });
    setIcon(rangeBtn.createSpan({ cls: "ticktick-select-icon" }), "calendar-clock");
    rangeBtn.createSpan({ cls: "ticktick-filter-select-label", text: rangeLabels[this.rangePreset] });
    setIcon(rangeBtn.createSpan({ cls: "ticktick-select-chevron" }), "chevron-down");
    rangeBtn.addEventListener("click", (event) => {
      const menu = new Menu();
      for (const [preset, label] of [
        ["1y", "۱ سال آینده (پیش‌فرض)"],
        ["all", "همهٔ تسک‌های بازه‌ای"],
        ["6m", "۶ ماه آینده"],
        ["3m", "۳ ماه آینده"]
      ] as Array<[TimelineRangePreset, string]>) {
        menu.addItem(item => {
          item.setTitle(label)
            .setChecked(this.rangePreset === preset)
            .onClick(() => {
              this.rangePreset = preset;
              this.windowStart = null;
              this.windowEnd = null;
              this.savedScrollLeft = null;
              this.hasInitialScrolled = false;
              void this.render(true);
            });
        });
      }
      menu.showAtMouseEvent(event);
    });
  }

  private renderFilterBar(projects: TickTickProject[], tasks: TickTickTask[], backlogCount: number) {
    const filterContainer = this.element.createDiv({ cls: "ticktick-timeline-filter-container" });

    const filterHost: FilterBarHost = {
      app: this.host.app,
      scope: "timeline",
      projects: () => projects.map(p => ({ id: String(p.id), name: p.name })),
      tags: () => [...new Set(tasks.flatMap(t => t.tags ?? []).map(String))],
      savedViews: () => this.host.savedViews ? this.host.savedViews() : [],
      saveSavedViews: async (views) => {
        if (this.host.saveSavedViews) await this.host.saveSavedViews(views);
      },
      filterState: () => this.filterState,
      onFilterChange: (state) => {
        this.filterState = state;
        void this.render(true);
      },
      // Place action buttons inside the search row of the filter bar!
      customActions: (actionsSlot) => {
        // Backlog Toggle Button
        const backlogBtn = actionsSlot.createEl("button", {
          cls: `ticktick-planner-toggle-btn ${this.showBacklog ? "is-active" : ""}`,
          attr: { type: "button", "aria-label": "تسک‌های بدون بازه و نقطه‌ای" }
        });
        const backlogIcon = backlogBtn.createSpan({ cls: "mod-icon" });
        setIcon(backlogIcon, "layers");
        backlogBtn.createSpan({ text: `تسک‌های بدون بازه (${backlogCount})` });
        backlogBtn.addEventListener("click", () => {
          this.showBacklog = !this.showBacklog;
          void this.render(true);
        });

        // Color Mode Menu Button
        const colorLabels: Record<TimelineColorMode, string> = {
          project: "رنگ: پروژه",
          tag: "رنگ: برچسب",
          priority: "رنگ: اولویت",
          uniform: "رنگ: یکدست"
        };

        const colorBtn = actionsSlot.createEl("button", {
          cls: "ticktick-planner-toggle-btn",
          attr: { type: "button", "aria-label": "پالت رنگ‌بندی" }
        });
        const paletteIcon = colorBtn.createSpan({ cls: "mod-icon" });
        setIcon(paletteIcon, "palette");
        colorBtn.createSpan({ text: colorLabels[this.colorMode] });

        colorBtn.addEventListener("click", (event) => {
          const menu = new Menu();
          for (const [mode, label] of [
            ["project", "بر اساس پروژه"],
            ["tag", "بر اساس برچسب"],
            ["priority", "بر اساس اولویت"],
            ["uniform", "رنگ یکدست"]
          ] as Array<[TimelineColorMode, string]>) {
            menu.addItem(item => {
              item.setTitle(label)
                .setChecked(this.colorMode === mode)
                .onClick(() => {
                  this.colorMode = mode;
                  void this.render(true);
                });
            });
          }
          menu.showAtMouseEvent(event);
        });
      }
    };

    this.filterBarInstance = new FilterBar(filterContainer, filterHost);
    this.filterBarInstance.render();
  }

  private renderTimelineGrid(
    canvas: HTMLElement,
    rangeItems: Array<{ task: TickTickTask; range: { start: string; end: string } }>,
    projectMap: Map<string, TickTickProject>
  ) {
    if (!this.windowStart || !this.windowEnd) return;

    const grid = generateTimelineGrid(this.windowStart, this.windowEnd, this.zoom, this.host.firstWeekday);
    const totalDays = grid.days.length;
    const today = todayInZone(this.host.timeZone);

    const colWidthPx = this.zoom === "day" ? 54 : this.zoom === "week" ? 22 : 8;

    const scrollArea = canvas.createDiv({ cls: "ticktick-timeline-scroll-area" });
    this.scrollAreaEl = scrollArea;

    const gridEl = scrollArea.createDiv({ cls: "ticktick-timeline-grid" });
    gridEl.style.setProperty("--grid-col-width", `${colWidthPx}px`);
    gridEl.style.gridTemplateColumns = `repeat(${totalDays}, ${colWidthPx}px)`;

    // 1. Header Row
    const headerRow = gridEl.createDiv({ cls: "ticktick-timeline-header-row" });
    headerRow.style.gridColumn = `1 / span ${totalDays}`;
    headerRow.style.gridTemplateColumns = gridEl.style.gridTemplateColumns;

    for (const rawCol of grid.columns) {
      const col = rawCol as any;
      const colKey = String(col.key ?? "");
      const isColToday = colKey === today;
      const colHeader = headerRow.createDiv({
        cls: `ticktick-timeline-col-header ${isColToday ? "is-today" : ""}`
      });
      colHeader.style.gridColumn = `${col.colStart} / span ${col.colSpan}`;
      if (this.zoom === "day") {
        const jsDate = new Date(`${col.date ?? colKey}T12:00:00Z`);
        const weekdayName = new Intl.DateTimeFormat("fa-IR-u-ca-persian", { weekday: "narrow" }).format(jsDate);
        const dayNum = new Intl.DateTimeFormat("fa-IR-u-ca-persian", { day: "numeric" }).format(jsDate);
        const isWeekend = jsDate.getUTCDay() === 5;
        if (isWeekend) colHeader.addClass("is-weekend");
        colHeader.createDiv({ cls: "ticktick-col-weekday", text: weekdayName });
        const dayNumEl = colHeader.createDiv({ cls: "ticktick-col-daynum", text: dayNum });
        if (isColToday) dayNumEl.addClass("is-today-badge");
      } else if (this.zoom === "week") {
        const startDay = col.start ?? colKey;
        const endDay = col.end ?? colKey;
        const pStart = formatPersianDate(startDay, this.host.timeZone).replace(/\s*\d{4}$/, "");
        const pEnd = formatPersianDate(endDay, this.host.timeZone).replace(/\s*\d{4}$/, "");
        colHeader.createDiv({ cls: "ticktick-col-week-title", text: `${pStart} تا ${pEnd}` });
      } else {
        const jsDate = new Date(`${col.start ?? colKey}T12:00:00Z`);
        const monthName = new Intl.DateTimeFormat("fa-IR-u-ca-persian", { month: "long", year: "numeric" }).format(jsDate);
        colHeader.createDiv({ cls: "ticktick-col-month-title", text: monthName });
      }
    }

    // 2. Today Indicator Column Stripe
    const todayIndex = grid.days.indexOf(today);
    if (todayIndex >= 0) {
      const todayStripe = gridEl.createDiv({ cls: "ticktick-timeline-today-stripe" });
      todayStripe.style.gridColumn = `${todayIndex + 1} / span 1`;
    }

    // 3. Restore Scroll position immediately or perform initial scroll
    if (this.savedScrollLeft !== null) {
      this.isProgrammaticScroll = true;
      scrollArea.scrollLeft = this.savedScrollLeft;
      requestAnimationFrame(() => {
        if (this.scrollAreaEl && this.savedScrollLeft !== null) {
          this.scrollAreaEl.scrollLeft = this.savedScrollLeft;
        }
        setTimeout(() => { this.isProgrammaticScroll = false; }, 80);
      });
    } else if (!this.hasInitialScrolled) {
      this.scrollToToday(false);
      this.hasInitialScrolled = true;
    }

    // 4. Scroll listener after restoring scroll
    scrollArea.addEventListener("scroll", () => {
      if (!this.isProgrammaticScroll) {
        this.savedScrollLeft = scrollArea.scrollLeft;
      }
    }, { passive: true });

    scrollArea.addEventListener("wheel", (e: WheelEvent) => {
      if (e.ctrlKey || scrollArea.scrollWidth <= scrollArea.clientWidth) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      scrollArea.scrollBy({ left: -e.deltaY * 1.5, behavior: "auto" });
    }, { passive: false });

    // 5. Pointer Drag-to-Pan on Canvas
    this.bindCanvasPan(scrollArea);

    // 6. Project Grouping & Packed Lanes
    const visibleRangeItems = rangeItems.filter(item => {
      return item.range.end >= this.windowStart! && item.range.start <= this.windowEnd!;
    });

    const byProject = new Map<string, Array<{ task: TickTickTask; range: { start: string; end: string } }>>();
    for (const item of visibleRangeItems) {
      const pId = String(item.task.projectId || "inbox");
      if (!byProject.has(pId)) byProject.set(pId, []);
      byProject.get(pId)!.push(item);
    }

    if (byProject.size === 0) {
      const emptyState = gridEl.createDiv({ cls: "ticktick-timeline-empty" });
      emptyState.style.gridColumn = `1 / span ${totalDays}`;
      emptyState.createDiv({
        cls: "ticktick-empty-desc",
        text: "هیچ تسک زمان‌داری در این بازه یافت نشد. می‌توانید با دکمه‌های «‹» و «›» در زمان جابجا شوید یا از «تسک‌های بدون بازه» تسک‌ها را اضافه کنید."
      });
      return;
    }

    for (const [projectId, items] of byProject.entries()) {
      const project = projectMap.get(projectId);
      const projName = project?.name ?? (projectId === "inbox" ? "صندوق ورودی" : "پروژه");
      const projColor = project?.color ?? "#7c6cff";

      const projHeader = gridEl.createDiv({ cls: "ticktick-timeline-project-row" });
      projHeader.style.gridColumn = `1 / span ${totalDays}`;
      const colorDot = projHeader.createSpan({ cls: "ticktick-project-dot" });
      colorDot.style.backgroundColor = projColor;
      projHeader.createSpan({ cls: "ticktick-project-name", text: projName });
      projHeader.createSpan({ cls: "ticktick-project-count", text: `(${items.length})` });

      const packed = packTimelineLanes(items);

      for (let laneIdx = 0; laneIdx < packed.totalLanes; laneIdx++) {
        const laneTasks = packed.assignments.filter(a => a.laneIndex === laneIdx);
        const laneRow = gridEl.createDiv({ cls: "ticktick-timeline-lane-row" });
        laneRow.style.gridColumn = `1 / span ${totalDays}`;
        laneRow.style.gridTemplateColumns = gridEl.style.gridTemplateColumns;

        for (const assignment of laneTasks) {
          this.renderRangeBar(laneRow, assignment.task, assignment.range, grid.days[0], totalDays, colWidthPx);
        }
      }
    }
  }

  private bindCanvasPan(scrollArea: HTMLElement) {
    let isPanning = false;
    let startX = 0;
    let initialScrollLeft = 0;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || e.pointerType === "touch") return;
      const target = e.target as HTMLElement;
      if (target.closest(".ticktick-timeline-bar, .ticktick-timeline-handle, button, input, .ticktick-backlog-card")) {
        return;
      }
      isPanning = true;
      startX = e.clientX;
      initialScrollLeft = scrollArea.scrollLeft;
      scrollArea.addClass("is-panning");
      try { scrollArea.setPointerCapture(e.pointerId); } catch {}
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!isPanning) return;
      const dx = e.clientX - startX;
      scrollArea.scrollLeft = initialScrollLeft - dx;
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!isPanning) return;
      isPanning = false;
      scrollArea.removeClass("is-panning");
      try { scrollArea.releasePointerCapture(e.pointerId); } catch {}
    };

    scrollArea.addEventListener("pointerdown", onPointerDown);
    scrollArea.addEventListener("pointermove", onPointerMove);
    scrollArea.addEventListener("pointerup", onPointerUp);
    scrollArea.addEventListener("pointercancel", onPointerUp);
  }

  private scrollToToday(smooth = false) {
    requestAnimationFrame(() => {
      if (!this.scrollAreaEl) return;
      const todayMarker = this.scrollAreaEl.querySelector(".ticktick-timeline-col-header.is-today, .ticktick-timeline-today-stripe");
      if (todayMarker && typeof (todayMarker as HTMLElement).scrollIntoView === "function") {
        (todayMarker as HTMLElement).scrollIntoView({
          behavior: smooth ? "smooth" : "auto",
          inline: "center",
          block: "nearest"
        });
        setTimeout(() => {
          if (this.scrollAreaEl) {
            this.savedScrollLeft = this.scrollAreaEl.scrollLeft;
          }
        }, 120);
      }
    });
  }

  private renderRangeBar(
    container: HTMLElement,
    task: TickTickTask,
    range: { start: string; end: string },
    gridStartDay: string,
    totalGridDays: number,
    colWidthPx: number
  ) {
    const placement = computeBarGridPlacement(range, gridStartDay, totalGridDays);
    const tone = getTimelineTaskTone(task, this.colorMode);
    const priority = taskPriority(task.priority);
    const isCompleted = Number(task.status ?? 0) !== 0;

    const bar = container.createDiv({
      cls: `ticktick-timeline-bar ticktick-planner-range-task priority-${priority.value} ${isCompleted ? "is-completed" : ""}`,
      attr: {
        role: "button",
        tabindex: "0",
        title: `${task.title} · ${formatPersianDate(range.start, this.host.timeZone)} تا ${formatPersianDate(range.end, this.host.timeZone)}`
      }
    });
    bar.dataset.taskId = String(task.id);
    bar.style.gridColumn = placement.gridColumn;
    if (bulkSelectionStore.isSelected(String(task.id))) {
      bar.addClass("is-bulk-selected");
    }
    bar.style.setProperty("--ticktick-task-tone", tone);

    // Left Handle (Start Date in RTL)
    const handleStart = bar.createDiv({
      cls: "ticktick-timeline-handle handle-start",
      attr: { "data-edge": "start", title: "تغییر تاریخ شروع" }
    });

    // Checkbox (circular, unified with planning calendar)
    const check = bar.createEl("input", {
      type: "checkbox",
      cls: "ticktick-range-check",
      attr: { "aria-label": `تکمیل ${task.title}` }
    });
    check.checked = isCompleted;
    check.disabled = isCompleted;
    check.addEventListener("click", e => e.stopPropagation());
    check.addEventListener("pointerdown", e => e.stopPropagation());
    check.addEventListener("change", async () => {
      await this.host.complete(task);
      await this.render(true);
    });

    // Title
    bar.createSpan({
      cls: "ticktick-range-title",
      text: cleanTaskTitle(task.title || "بدون عنوان")
    });

    // Date Badge (only when bar has sufficient width to avoid overflow)
    const minSpanForBadge = this.zoom === "day" ? 3 : this.zoom === "week" ? 6 : 14;
    if (placement.colSpan >= minSpanForBadge) {
      const pStart = formatPersianDate(range.start, this.host.timeZone);
      const pEnd = formatPersianDate(range.end, this.host.timeZone);
      bar.createSpan({
        cls: "ticktick-range-dates-badge",
        text: `${pStart} تا ${pEnd}`
      });
    }

    // Right Handle (Due Date in RTL)
    const handleDue = bar.createDiv({
      cls: "ticktick-timeline-handle handle-due",
      attr: { "data-edge": "due", title: "تغییر تاریخ پایان" }
    });

    // Click on bar content opens details modal
    const openDetails = () => {
      new TaskDetailsModal(this.host.app, task, {
        complete: async () => {
          await this.host.complete(task);
          await this.render(true);
        },
        load: item => this.host.load(item),
        edit: item => this.host.edit(item),
        changed: async () => {
          await this.host.refresh();
          await this.render(true);
        },
        allTasks: () => this.host.tasks(),
      }).open();
    };

    bar.addEventListener("click", (e) => {
      if (this.activeDrag || this.wasDraggedRecently) return;
      const target = e.target as HTMLElement;
      if (target.closest(".ticktick-range-check, .ticktick-timeline-handle")) return;
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        const sel = bulkSelectionStore.toggle(String(task.id));
        bar.toggleClass("is-bulk-selected", sel);
        return;
      }
      openDetails();
    });

    bar.addEventListener("keydown", (e) => {
      if (e.key === "x" || ((e.key === "Enter" || e.key === " ") && (e.shiftKey || e.ctrlKey))) {
        e.preventDefault();
        e.stopPropagation();
        const sel = bulkSelectionStore.toggle(String(task.id));
        bar.toggleClass("is-bulk-selected", sel);
        return;
      }
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openDetails();
      }
    });

    // Attach Pointer Drag / Resize Listeners
    this.bindPointerInteractions(bar, handleStart, handleDue, task, range, colWidthPx);
  }

  private bindPointerInteractions(
    bar: HTMLElement,
    handleStart: HTMLElement,
    handleDue: HTMLElement,
    task: TickTickTask,
    range: { start: string; end: string },
    colWidthPx: number
  ) {
    const onPointerDown = (event: PointerEvent, edge: "both" | "start" | "due") => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();

      const startX = event.clientX;
      let deltaDays = 0;

      // Create floating preview tooltip
      const previewEl = document.body.createDiv({ cls: "ticktick-timeline-drag-preview" });
      const pInitStart = formatPersianDate(range.start, this.host.timeZone);
      const pInitDue = formatPersianDate(range.end, this.host.timeZone);
      previewEl.setText(`بازه: ${pInitStart} تا ${pInitDue}`);
      previewEl.style.left = `${event.clientX + 16}px`;
      previewEl.style.top = `${event.clientY + 16}px`;

      bar.addClass("is-dragging");

      this.activeDrag = {
        task,
        edge,
        startX,
        initialStart: range.start,
        initialDue: range.end,
        deltaDays: 0,
        previewEl,
        barEl: bar
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (!this.activeDrag) return;

        const dx = startX - moveEvent.clientX;
        deltaDays = Math.round(dx / colWidthPx);
        this.activeDrag.deltaDays = deltaDays;

        const shifted = shiftTimelineEndpoints(task, deltaDays, edge, this.host.timeZone);
        const newStart = toDateKey(shifted.startDate, this.host.timeZone);
        const newDue = toDateKey(shifted.dueDate, this.host.timeZone);

        const edgeLabel = edge === "both" ? "جابجایی بازه" : edge === "start" ? "تنظیم تاریخ شروع" : "تنظیم سررسید";
        const pStart = newStart ? formatPersianDate(newStart, this.host.timeZone) : "—";
        const pDue = newDue ? formatPersianDate(newDue, this.host.timeZone) : "—";
        previewEl.setText(`${edgeLabel}: ${pStart} تا ${pDue} (${deltaDays >= 0 ? `+${deltaDays}` : deltaDays} روز)`);
        previewEl.style.left = `${moveEvent.clientX + 16}px`;
        previewEl.style.top = `${moveEvent.clientY + 16}px`;
      };

      const onPointerUp = async () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("keydown", onKeyDown);

        if (!this.activeDrag) return;

        previewEl.remove();
        bar.removeClass("is-dragging");

        const finalDelta = this.activeDrag.deltaDays;
        const activeEdge = this.activeDrag.edge;
        this.activeDrag = null;

        if (finalDelta !== 0) {
          this.wasDraggedRecently = true;
          setTimeout(() => { this.wasDraggedRecently = false; }, 250);
          const shifted = shiftTimelineEndpoints(task, finalDelta, activeEdge, this.host.timeZone);
          const nextStart = toDateKey(shifted.startDate, this.host.timeZone);
          const nextDue = toDateKey(shifted.dueDate, this.host.timeZone);

          try {
            const pStart = nextStart ? formatPersianDate(nextStart, this.host.timeZone) : "—";
            const pDue = nextDue ? formatPersianDate(nextDue, this.host.timeZone) : "—";
            new Notice(`در حال بروزرسانی بازهٔ تسک به ${pStart} تا ${pDue}...`);
            await this.host.rescheduleRange(task, nextStart, nextDue);
            new Notice("بازه با موفقیت تنظیم شد.");
            await this.render(true);
          } catch (err) {
            new Notice(`خطا در ذخیرهٔ بازه: ${err instanceof Error ? err.message : String(err)}`);
            await this.render(true);
          }
        }
      };

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape") {
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("keydown", onKeyDown);

          previewEl.remove();
          bar.removeClass("is-dragging");
          this.activeDrag = null;
          new Notice("جابجایی لغو شد.");
        }
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("keydown", onKeyDown);
    };

    // Body drag moves both endpoints
    bar.addEventListener("pointerdown", (e) => onPointerDown(e, "both"));

    // Handle drags resize single endpoint
    handleStart.addEventListener("pointerdown", (e) => onPointerDown(e, "start"));
    handleDue.addEventListener("pointerdown", (e) => onPointerDown(e, "due"));
  }

  private renderBacklogPanel(
    container: HTMLElement,
    pointTasks: Array<{ task: TickTickTask; range: { start: string; end: string } }>,
    backlogTasks: TickTickTask[],
    projectMap: Map<string, TickTickProject>
  ) {
    const totalCount = pointTasks.length + backlogTasks.length;
    const panel = container.createDiv({ cls: "ticktick-timeline-backlog-panel" });

    // 1. Header with title, count badge, and close button
    const header = panel.createDiv({ cls: "ticktick-backlog-header" });
    const titleArea = header.createDiv({ cls: "ticktick-backlog-title-area" });
    const iconSpan = titleArea.createSpan({ cls: "mod-icon" });
    setIcon(iconSpan, "layers");
    titleArea.createSpan({ cls: "ticktick-backlog-title", text: "تسک‌های بدون بازه" });
    titleArea.createSpan({ cls: "ticktick-backlog-badge", text: String(totalCount) });

    const closeBtn = header.createEl("button", {
      cls: "ticktick-backlog-close mod-icon",
      attr: { type: "button", "aria-label": "بستن پنل" }
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => {
      this.showBacklog = false;
      void this.render(true);
    });

    // 2. Search input
    const searchWrapper = panel.createDiv({ cls: "ticktick-backlog-search-wrapper" });
    const searchIcon = searchWrapper.createSpan({ cls: "mod-icon search-icon" });
    setIcon(searchIcon, "search");
    const searchInput = searchWrapper.createEl("input", {
      type: "search",
      cls: "ticktick-backlog-search-input",
      placeholder: "جست‌وجو در تسک‌های بدون بازه…"
    });
    searchInput.value = this.backlogSearch;

    const clearSearchBtn = searchWrapper.createEl("button", {
      cls: `ticktick-backlog-search-clear mod-icon ${this.backlogSearch ? "is-visible" : ""}`,
      attr: { type: "button", "aria-label": "پاک کردن متن" }
    });
    setIcon(clearSearchBtn, "x");
    clearSearchBtn.addEventListener("click", () => {
      this.backlogSearch = "";
      searchInput.value = "";
      clearSearchBtn.removeClass("is-visible");
      renderCards();
    });

    searchInput.addEventListener("input", () => {
      this.backlogSearch = searchInput.value.trim().toLowerCase();
      clearSearchBtn.toggleClass("is-visible", Boolean(this.backlogSearch));
      renderCards();
    });

    // 3. Segmented Tabs: همه | نقطه‌ای | بدون تاریخ
    const tabsRow = panel.createDiv({ cls: "ticktick-backlog-tabs" });
    const tabs: Array<{ id: "all" | "point" | "unscheduled"; label: string; count: number }> = [
      { id: "all", label: "همه", count: totalCount },
      { id: "point", label: "نقطه‌ای", count: pointTasks.length },
      { id: "unscheduled", label: "بدون تاریخ", count: backlogTasks.length }
    ];

    const tabButtons = new Map<string, HTMLElement>();
    for (const tab of tabs) {
      const tabBtn = tabsRow.createEl("button", {
        cls: `ticktick-backlog-tab-btn ${this.backlogTab === tab.id ? "is-active" : ""}`,
        text: `${tab.label} (${tab.count})`,
        attr: { type: "button" }
      });
      tabButtons.set(tab.id, tabBtn);
      tabBtn.addEventListener("click", () => {
        this.backlogTab = tab.id;
        for (const [id, btn] of tabButtons) {
          btn.toggleClass("is-active", id === tab.id);
        }
        renderCards();
      });
    }

    // 4. Vertical Scrollable List with preserved scroll position
    const listContainer = panel.createDiv({ cls: "ticktick-backlog-list" });
    this.backlogListEl = listContainer;

    listContainer.addEventListener("scroll", () => {
      this.savedBacklogScrollTop = listContainer.scrollTop;
    }, { passive: true });

    const renderCards = () => {
      listContainer.empty();

      // Collect items based on active tab
      const itemsToRender: Array<{
        task: TickTickTask;
        type: "point" | "unscheduled";
        pointRange?: { start: string; end: string };
      }> = [];

      if (this.backlogTab === "all" || this.backlogTab === "point") {
        for (const item of pointTasks) {
          itemsToRender.push({ task: item.task, type: "point", pointRange: item.range });
        }
      }

      if (this.backlogTab === "all" || this.backlogTab === "unscheduled") {
        for (const task of backlogTasks) {
          itemsToRender.push({ task, type: "unscheduled" });
        }
      }

      // Filter by search text
      const filtered = this.backlogSearch
        ? itemsToRender.filter(it => (it.task.title || "").toLowerCase().includes(this.backlogSearch))
        : itemsToRender;

      if (filtered.length === 0) {
        const emptyEl = listContainer.createDiv({ cls: "ticktick-backlog-empty" });
        emptyEl.setText(this.backlogSearch ? "هیچ تسکی با این عنوان یافت نشد." : "هیچ تسکی در این بخش وجود ندارد.");
        return;
      }

      for (const item of filtered) {
        const { task, type, pointRange } = item;
        const project = projectMap.get(String(task.projectId));
        const projName = project?.name ?? (String(task.projectId) === "inbox" ? "صندوق ورودی" : "پروژه");
        const projColor = project?.color ?? "#7c6cff";

        const card = listContainer.createDiv({
          cls: `ticktick-backlog-card is-${type}`,
          attr: { role: "button", tabindex: "0" }
        });
        card.dataset.taskId = String(task.id);

        if (bulkSelectionStore.isSelected(String(task.id))) {
          card.addClass("is-bulk-selected");
        }

        // Top meta row: Project pill + Priority flag
        const metaRow = card.createDiv({ cls: "ticktick-backlog-card-meta" });
        const projPill = metaRow.createSpan({ cls: "ticktick-backlog-proj-pill" });
        const dot = projPill.createSpan({ cls: "ticktick-project-dot" });
        dot.style.backgroundColor = projColor;
        projPill.createSpan({ text: projName });

        if (task.priority && task.priority > 0) {
          const prio = taskPriority(task.priority);
          const prioBadge = metaRow.createSpan({ cls: `ticktick-backlog-prio-badge prio-${prio.value}` });
          prioBadge.setText(prio.label);
        }

        // Title row
        card.createDiv({
          cls: "ticktick-backlog-card-title",
          text: cleanTaskTitle(task.title || "بدون عنوان")
        });

        // Date row
        const dateRow = card.createDiv({ cls: "ticktick-backlog-card-date-row" });
        if (type === "point" && pointRange?.end) {
          const calIcon = dateRow.createSpan({ cls: "mod-icon" });
          setIcon(calIcon, "calendar");
          dateRow.createSpan({
            cls: "ticktick-backlog-date-text",
            text: `سررسید: ${formatPersianDate(pointRange.end, this.host.timeZone)}`
          });
        } else {
          dateRow.createSpan({
            cls: "ticktick-backlog-nodate-text",
            text: "بدون تاریخ سررسید"
          });
        }

        // Quick action button
        const planBtn = card.createEl("button", {
          cls: "ticktick-backlog-plan-btn",
          attr: { type: "button" }
        });
        const btnIcon = planBtn.createSpan({ cls: "mod-icon" });
        setIcon(btnIcon, "calendar-plus");

        if (type === "point" && pointRange?.end) {
          planBtn.createSpan({ text: "ایجاد بازهٔ ۳ روزه" });
          planBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const start = pointRange.end;
            const due = shiftCalendarDay(start, 3);
            await this.host.rescheduleRange(task, start, due);
            new Notice(`بازهٔ ۳ روزه برای «${cleanTaskTitle(task.title)}» ایجاد شد.`);
            await this.render(true);
          });
        } else {
          planBtn.createSpan({ text: "برنامه‌ریزی از امروز" });
          planBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const today = todayInZone(this.host.timeZone);
            const due = shiftCalendarDay(today, 2);
            await this.host.rescheduleRange(task, today, due);
            new Notice(`تسک «${cleanTaskTitle(task.title)}» از امروز برنامه‌ریزی شد.`);
            await this.render(true);
          });
        }

        // Card click opens TaskDetailsModal
        card.addEventListener("click", (e) => {
          const target = e.target as HTMLElement;
          if (target.closest("button, input")) return;
          if (e.shiftKey || e.ctrlKey || e.metaKey) {
            e.preventDefault();
            e.stopPropagation();
            const sel = bulkSelectionStore.toggle(String(task.id));
            card.toggleClass("is-bulk-selected", sel);
            return;
          }
          new TaskDetailsModal(this.host.app, task, {
            complete: async () => {
              await this.host.complete(task);
              await this.render(true);
            },
            load: item => this.host.load(item),
            edit: item => this.host.edit(item),
            changed: async () => {
              await this.host.refresh();
              await this.render(true);
            },
            allTasks: () => this.host.tasks(),
          }).open();
        });
      }

      // Restore vertical scroll position of the backlog list
      if (this.savedBacklogScrollTop > 0) {
        listContainer.scrollTop = this.savedBacklogScrollTop;
        requestAnimationFrame(() => {
          if (this.backlogListEl && this.savedBacklogScrollTop > 0) {
            this.backlogListEl.scrollTop = this.savedBacklogScrollTop;
          }
        });
      }
    };

    renderCards();
  }
}
