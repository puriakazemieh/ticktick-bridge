import { Component, MarkdownRenderChild, MarkdownRenderer, Menu, Notice, Plugin, TFile, requestUrl, setIcon } from "obsidian";
import { isScheduledForDay, toDateKey, todayInZone, gregorianDateKeyToJalali } from "../core/date.js";
import { TickTickClient } from "../core/ticktick-client.js";
import { normalizeWebSessionCookie, parseWebHabitCheckins } from "../core/ticktick-web-habits.js";
import { ManagedStorage, VaultAdapter } from "./managed-storage";
import { MarkdownSync } from "./markdown-sync";
import { MarkdownConflictModal, PendingMutationConflictModal } from "./conflict-modal";
import { PlanningCalendar, HabitDetailsModal } from "./planning-calendar";
import { renderUnifiedHabitCard } from "./habit-card";
import { ProjectBoard } from "./project-board";
import { ProjectTimeline } from "./project-timeline";
import { NoteImport, NoteImportModal } from "./note-import";
import { LocalHabitMigrationModal } from "./modals/local-habit-migration-modal";
import { mergeTaskDetails, reconcileOpenTasks, taskDescription } from "../core/task-description.js";
import { normalizeProjectData } from "../core/project-board.js";
import { createBulkOperationManifest, runBoundedQueue, formatBulkOutcomeReport, computeBulkTaskMutation } from "../core/bulk-operations.js";
import { probeTaskHierarchy } from "../core/task-hierarchy.js";

import type { BridgeSettings, BridgeCache, CachedHabitCheckin, PendingMutation, DashboardMode, ControlScreen, TaskDraft, TickTickTask, TickTickProject, TickTickHabit, ProjectBoardData, TickTickNote, SavedView, AuthStatus } from "./types";
import { VIEW_TYPE, HABIT_VIEW_TYPE, PLANNER_VIEW_TYPE, PROJECT_BOARD_VIEW_TYPE, CONTROL_VIEW_TYPE, TIMELINE_VIEW_TYPE, WEEKLY_REVIEW_VIEW_TYPE, EISENHOWER_MATRIX_VIEW_TYPE, TIMEBLOCK_PLANNER_VIEW_TYPE, HEATMAP_VIEW_TYPE, DEFAULT_SETTINGS } from "./constants";
import {
  currentPlatformName,
  appendChecklistSummary,
  formatTaskSchedule,
  formatRecurringTaskSchedule,
  cleanTaskDescription,
  cleanTaskTitle,
  habitIcon,
  resolveHabitGoal,
  habitDashboardSection,
  habitDashboardGroup,
  habitDashboardGroupLabel,
  habitStreak,
  parseRecurringDays,
  recurringTaskKind,
  shiftIsoDay,
  normalizeCache,
  escapeRegExp,
  checkboxSchedule,
  isHabitScheduledForCachedDay,
  dailyNoteDateFromPath,
  toTaskPayload,
  publicCacheMetadata
} from "./helpers";

import { openTaskEditor, confirmDelete } from "./modals/task-editor-modal";
import { HabitEditorModal, type HabitDraft, type HabitSection } from "./modals/habit-editor-modal";
import { QuickCaptureModal } from "./modals/quick-capture-modal";
import { bridgeEvents } from "./store";
import { TodayTasksView } from "./views/today-tasks-view";
import { TodayHabitsView } from "./views/today-habits-view";
import { PlanningView } from "./views/planning-view";
import { ProjectBoardView } from "./views/project-board-view";
import { TickTickControlView } from "./views/ticktick-control-view";
import { ProjectTimelineView } from "./views/project-timeline-view";
import { WeeklyReviewView } from "./views/weekly-review-view";
import { WeeklyReview } from "./weekly-review";
import { EisenhowerMatrixView } from "./views/eisenhower-matrix-view";
import { EisenhowerMatrix } from "./eisenhower-matrix";
import { TimeblockingPlannerView } from "./views/timeblocking-planner-view";
import { TimeblockingPlanner } from "./timeblocking-planner";
import { computeDayTimeSlots, findCurrentActiveBlock } from "../core/timeblocking.js";
import { PomodoroTimerService, PomodoroModal } from "./pomodoro-timer";
import { TaskTemplatesModal } from "./modals/task-templates-modal";
import { CountdownModal } from "./modals/countdown-modal";
import { StickyNotesModal } from "./modals/sticky-notes-modal";
import { formatPomodoroLogEntry, appendPomodoroLogToDailyNoteMarkdown } from "../core/pomodoro-engine.js";
import { injectBriefingIntoDailyNote, computeMorningBriefing, formatMorningBriefingMarkdown } from "../core/morning-briefing.js";
import { MorningBriefingModal } from "./modals/morning-briefing-modal";
import { ActivityHeatmapView } from "./views/activity-heatmap-view";
import { ActivityHeatmap } from "./activity-heatmap";
import { QueryBlockRenderer } from "./query-block";
import { TickTickEditorSuggest } from "./editor-suggest";
import { CanvasExportModal } from "./canvas-exporter";
import { ReminderService } from "./reminder-service";
import { TickTickBridgeSettings } from "./settings";

export default class TickTickBridgePlugin extends Plugin {
  settings: BridgeSettings = DEFAULT_SETTINGS;
  private cache: BridgeCache = { savedAt: "", tasks: [], projects: [], projectBoards: {}, habits: [], habitCheckins: {}, pending: [], conflicts: [], rateLimitedUntil: 0 };
  private habitCheckinCache = new Map<string, { status: number; value: number; goal: number }>();
  private syncTimer: number | null = null;
  private ribbonIcons: HTMLElement[] = [];
  private syncRibbonIcon: HTMLElement | null = null;
  private panelMenuRibbonIcon: HTMLElement | null = null;
  private taskBlocks = new Map<HTMLElement, string | undefined>();
  private habitBlocks = new Map<HTMLElement, { dashboard: boolean; day?: string }>();
  // Keep the rendered Markdown blocks in place when a background sync did
  // not actually change their data.  Replacing a code block recreates its DOM
  // tree, which also discards transient UI state and can move the preview's
  // scroll position.
  private taskBlockSignatures = new Map<HTMLElement, string>();
  private habitBlockSignatures = new Map<HTMLElement, string>();
  private dashboardStates = new Map<HTMLElement, { day: string; mode: DashboardMode }>();
  private checkboxImportTimers = new Map<string, number>();
  private syncInProgress = false;
  private rateLimitedUntil = 0;
  private managedStorage!: ManagedStorage;
  private markdownSync!: MarkdownSync;
  private noteImport!: NoteImport;
  private lastManagedReport = "هنوز گزارشی ثبت نشده است.";
  private timeblockStatusBarItem: HTMLElement | null = null;
  private timeblockStatusTimer: number | null = null;
  pomodoroService: PomodoroTimerService | null = null;
  private pomodoroStatusBarItem: HTMLElement | null = null;
  reminderService: ReminderService | null = null;
  private lastFullOfficialSync = 0;
  authStatus: AuthStatus = "unknown";
  lastAuthErrorMessage?: string;

  async onload() {
    this.managedStorage = new ManagedStorage(this.app.vault.adapter as unknown as VaultAdapter);
    const savedSettings = await this.loadData();
    const legacySettings = (savedSettings ?? {}) as Record<string, unknown>;
    const {
      projectRoot: _legacyProjectRoot,
      projectDependencies: _legacyProjectDependencies,
      projectTaskCatalog: _legacyProjectTaskCatalog,
      cache: savedCache,
      localHabitFolder: _legacyLocalHabitFolder,
      ...activeSettings
    } = legacySettings;
    this.settings = { ...DEFAULT_SETTINGS, ...activeSettings };
    // This Persian planner is intentionally Saturday-first. Older installs
    // persisted Monday as their legacy default, so migrate them once.
    if (this.settings.plannerFirstWeekday !== 6) this.settings.plannerFirstWeekday = 6;
    const privateCache = await this.managedStorage.readPrivateCache();
    this.cache = normalizeCache(privateCache ?? savedCache);
    this.rateLimitedUntil = Math.max(0, Number(this.cache.rateLimitedUntil ?? 0));
    this.markdownSync = new MarkdownSync(this.app, this.managedStorage, () => this.client(), () => this.settings, () => this.scheduledCheckboxProjectId());
    await this.markdownSync.initialize();
    this.noteImport = new NoteImport(this.app, this.managedStorage, () => this.settings.ticktickNotesFolder);
    if (!this.settings.apiToken?.trim()) {
      this.authStatus = "needs_auth";
      this.lastAuthErrorMessage = "توکن API وارد نشده است.";
    } else {
      this.authStatus = this.hasCache() ? "connected" : "unknown";
    }
    if (!privateCache || "projectRoot" in legacySettings || "projectDependencies" in legacySettings || "projectTaskCatalog" in legacySettings) await this.saveSettings();
    // Remove any restored workspace leaf from the retired project-planning view.
    this.app.workspace.onLayoutReady(() => {
      this.app.workspace.getLeavesOfType("ticktick-bridge-projects").forEach(leaf => leaf.detach());
    });
    this.addSettingTab(new TickTickBridgeSettings(this.app, this));
    this.registerView(VIEW_TYPE, leaf => new TodayTasksView(leaf, this));
    this.registerView(HABIT_VIEW_TYPE, leaf => new TodayHabitsView(leaf, this));
    this.registerView(PLANNER_VIEW_TYPE, leaf => new PlanningView(leaf, this));
    this.registerView(PROJECT_BOARD_VIEW_TYPE, leaf => new ProjectBoardView(leaf, this));
    this.registerView(CONTROL_VIEW_TYPE, leaf => new TickTickControlView(leaf, this));
    this.registerView(TIMELINE_VIEW_TYPE, leaf => new ProjectTimelineView(leaf, this));
    this.registerView(WEEKLY_REVIEW_VIEW_TYPE, leaf => new WeeklyReviewView(leaf, this));
    this.registerView(EISENHOWER_MATRIX_VIEW_TYPE, leaf => new EisenhowerMatrixView(leaf, this));
    this.registerView(TIMEBLOCK_PLANNER_VIEW_TYPE, leaf => new TimeblockingPlannerView(leaf, this));
    this.registerView(HEATMAP_VIEW_TYPE, leaf => new ActivityHeatmapView(leaf, this));
    this.registerMarkdownCodeBlockProcessor("ticktick-today", async (_source, element, context) => {
      const day = dailyNoteDateFromPath(context.sourcePath);
      this.taskBlocks.set(element, day);
      await this.renderTodayBlock(element, day);
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-habits", async (_source, element, context) => {
      const dashboard = context.sourcePath.includes("داشبورد برنامه‌ریزی");
      const day = dailyNoteDateFromPath(context.sourcePath);
      this.habitBlocks.set(element, { dashboard, day });
      await this.renderHabitBlock(element, dashboard, day);
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-recurring", async (_source, element) => this.renderRecurringBlock(element));
    this.registerMarkdownCodeBlockProcessor("ticktick-planner", async (_source, element) => {
      const planner = new PlanningCalendar(element, this.plannerHost());
      await planner.render();
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-board", async (_source, element) => {
      await new ProjectBoard(element, this.projectBoardHost()).render();
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-timeline", async (_source, element) => {
      await new ProjectTimeline(element, this.timelineHost()).render();
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-review", async (_source, element) => {
      await new WeeklyReview(element, this.weeklyReviewHost()).render();
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-matrix", async (_source, element) => {
      await new EisenhowerMatrix(element, this.eisenhowerMatrixHost()).render();
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-day-planner", async (_source, element) => {
      await new TimeblockingPlanner(element, this.timeblockingPlannerHost()).render();
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-heatmap", async (_source, element) => {
      await new ActivityHeatmap(element, this.activityHeatmapHost()).render();
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-query", async (source, element, context) => {
      await new QueryBlockRenderer(this.queryBlockHost()).render(source, element, context);
    });
    this.registerMarkdownCodeBlockProcessor("ticktick-briefing", async (_source, element, context) => {
      const today = todayInZone(this.settings.timeZone);
      const jalaliDate = gregorianDateKeyToJalali(today) || today;
      const briefing = computeMorningBriefing(this.cache.tasks, this.cache.habits, {
        today,
        timeZone: this.settings.timeZone
      });
      const md = formatMorningBriefingMarkdown(briefing, { jalaliDateStr: jalaliDate });
      element.empty();
      const child = new MarkdownRenderChild(element);
      context.addChild(child);
      await MarkdownRenderer.render(this.app, md, element, context.sourcePath, child);
    });
    this.registerEditorSuggest(new TickTickEditorSuggest(this.app, this));
    this.configurePanelMenuRibbonIcon();
    this.configureSyncRibbonIcon();
    this.configureRibbonIcons();
    this.addCommand({ id: "open-task-editor", name: "افزودن تسک جدید (Add task modal)", callback: () => void this.createTaskFromSurface() });
    this.addCommand({ id: "quick-capture-task", name: "ثبت سریع تسک با زبان طبیعی (Quick capture NLP)", callback: () => this.openQuickCaptureModal() });
    this.addCommand({ id: "open-morning-briefing", name: "بریفینگ صبحگاهی (Morning briefing and daily kickoff)", callback: () => this.openMorningBriefing() });
    this.addCommand({ id: "open-project-board", name: "نمای کانبان (Open Kanban Board)", callback: () => this.openProjectBoardView() });
    this.addCommand({ id: "open-weekly-planner", name: "نمای تقویم و برنامه‌ریزی (Open Weekly/Monthly Planner)", callback: () => this.openPlannerView() });
    this.addCommand({ id: "open-eisenhower-matrix", name: "نمای ماتریس آیزنهاور (Open Eisenhower Decision Matrix)", callback: () => this.openEisenhowerMatrixView() });
    this.addCommand({ id: "open-timeblocking-planner", name: "نمای زمان‌بندی و تایم‌بلاک‌ها (Open Timeblocking Planner)", callback: () => this.openTimeblockingPlannerView() });
    this.addCommand({ id: "open-project-timeline", name: "نمای تایم‌لاین و گانت (Open Project Timeline & Gantt)", callback: () => this.openTimelineView() });
    this.addCommand({ id: "open-weekly-review", name: "نمای مرور هفتگی و پیشرفت (Open Weekly Review Dashboard)", callback: () => this.openWeeklyReviewView() });
    this.addCommand({ id: "open-activity-heatmap", name: "نمای نقشه فعالیت و هیت‌مپ (Open Activity Heatmap)", callback: () => this.openActivityHeatmapView() });
    this.addCommand({ id: "open-today-tasks", name: "تسک‌های امروز (Open today's tasks)", callback: () => this.openTodayView() });
    this.addCommand({ id: "open-today-habits", name: "عادت‌های امروز (Open today's habits)", callback: () => this.openHabitView() });
    this.addCommand({ id: "open-habit-editor", name: "افزودن عادت جدید (Add new habit)", callback: () => void this.openHabitEditor() });
    this.addCommand({ id: "open-pomodoro-timer", name: "تایمر تمرکز عمیق و پومودورو (Open Pomodoro timer)", callback: () => this.openPomodoroModal() });
    this.addCommand({ id: "open-task-templates", name: "قالب‌های تسک (Open Task Templates)", callback: () => this.openTaskTemplatesModal() });
    this.addCommand({ id: "open-countdowns", name: "شمارش معکوس رویدادها (Open Countdowns)", callback: () => this.openCountdownModal() });
    this.addCommand({ id: "open-sticky-notes", name: "یادداشت‌های سریع (Open Sticky Notes)", callback: () => this.openStickyNotesModal() });
    this.addCommand({ id: "open-ticktick-sync-center", name: "مرکز همگام‌سازی و تعارض‌ها (Open Sync Center)", callback: () => this.openControlPage("sync") });
    this.addCommand({ id: "preview-ticktick-notes", name: "پیش‌نمایش انتقال یادداشت‌ها (Preview Notes Import)", callback: () => this.openControlPage("notes") });
    this.addCommand({ id: "review-local-habits", name: "مرور و مایگریشن عادت‌های محلی (Review Local Habits)", callback: () => this.openLocalHabitReviewModal() });
    this.addCommand({ id: "export-tasks-to-canvas", name: "Export tasks to visual Obsidian Canvas", callback: () => this.openCanvasExportModal() });
    this.addCommand({ id: "test-reminder-chime", name: "Test reminder audio chime", callback: () => this.reminderService?.playReminderChime() });
    this.addCommand({ id: "probe-task-hierarchy", name: "Probe task hierarchy and generate audit report", callback: () => this.probeTaskHierarchyAndReport() });
    this.addCommand({ id: "open-smart-views", name: "Open smart views (TickTick board)", callback: () => this.openProjectBoardView() });
    this.addCommand({ id: "refresh-project-board", name: "Refresh TickTick project board", callback: () => this.syncNow() });
    this.addCommand({ id: "sync-now", name: "Sync TickTick now", callback: () => this.syncNow() });
    this.addCommand({ id: "preview-markdown-sync", name: "Preview Markdown ↔ TickTick sync", callback: () => this.previewMarkdownSync() });
    this.addCommand({ id: "apply-markdown-sync", name: "Apply Markdown ↔ TickTick sync preview", callback: () => this.applyMarkdownSync() });
    this.addCommand({ id: "open-markdown-sync-conflicts", name: "Open Markdown sync conflicts", callback: () => this.openMarkdownSyncConflicts() });
    this.addCommand({ id: "repair-markdown-bindings", name: "Repair legacy Markdown bindings", callback: () => this.repairMarkdownBindings() });
    this.addCommand({ id: "import-ticktick-checkboxes", name: "Preview #ticktick checkboxes", callback: () => this.previewMarkdownSync() });
    this.addCommand({ id: "migrate-legacy-root-backups", name: "انتقال فایل‌های بکاپ قدیمی به پوشه مدیریت‌شده (.ticktick/backups/)", callback: () => void this.migrateLegacyRootBackups() });
    this.addCommand({ id: "open-managed-reports", name: "مشاهده گزارش پشتیبان‌گیری و ذخیره‌سازی TickTick", callback: () => this.openControlPage("reports") });
    this.registerEvent(this.app.vault.on("modify", file => {
      if (file instanceof TFile && file.extension === "md") this.queueTaggedCheckboxImport(file);
    }));
    this.configureAutomaticSync();
    this.timeblockStatusBarItem = this.addStatusBarItem();
    this.timeblockStatusBarItem.addClass("ticktick-timeblock-status-bar");
    this.updateTimeblockStatusBar();
    this.timeblockStatusTimer = window.setInterval(() => this.updateTimeblockStatusBar(), 60000);
    this.pomodoroStatusBarItem = this.addStatusBarItem();
    this.pomodoroStatusBarItem.addClass("ticktick-pomodoro-status-bar");
    this.pomodoroStatusBarItem.addClass("is-hidden");
    this.pomodoroStatusBarItem.addEventListener("click", () => this.openPomodoroModal());
    this.pomodoroService = new PomodoroTimerService({
      app: this.app,
      timeZone: this.settings.timeZone,
      dailyNoteFolder: this.settings.dailyNoteFolder,
      tasks: () => this.cache.tasks,
      updateTask: async (mutation) => this.updateTask(mutation),
      completeTask: async (task) => this.completeTask(task),
      logPomodoroToDailyNote: async (session) => this.logPomodoroToDailyNote(session),
      onSessionRecorded: async (record) => {
        let syncedToWeb = false;
        if (this.settings.syncFocusToWeb) {
          const res = await this.webPushFocusRecord(record);
          syncedToWeb = Boolean(res);
        }
        const savedRecord = { ...record, syncedToWeb };
        const current = Array.isArray(this.settings.focusHistory) ? this.settings.focusHistory : [];
        this.settings.focusHistory = [savedRecord, ...current].slice(0, 500);
        await this.saveSettings();
        return syncedToWeb;
      },
      getFocusHistory: () => Array.isArray(this.settings.focusHistory) ? this.settings.focusHistory : [],
      getFocusQueue: () => Array.isArray(this.settings.focusQueue) ? this.settings.focusQueue : [],
      saveFocusQueue: async (ids) => {
        this.settings.focusQueue = ids;
        await this.saveSettings();
      },
      getPomodoroSettings: () => this.settings.pomodoroSettings ?? {
        focusMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        sessionsBeforeLongBreak: 4,
        ambientSound: "off",
        ambientVolume: 0.25,
      },
      savePomodoroSettings: async (next) => {
        this.settings.pomodoroSettings = next;
        await this.saveSettings();
      },
      fetchWebFocusStats: () => this.webFocusStats(),
      onStateChanged: (st) => this.updatePomodoroStatusBar(st),
    });
    this.reminderService = new ReminderService(this);
    this.reminderService.start();
    // Build the complete local mirror after Obsidian has finished opening.
    // The UI can then stay entirely local between background syncs.
    this.app.workspace.onLayoutReady(() => void this.syncNow({ quiet: true }));
  }

  onunload() {
    if (this.timeblockStatusTimer !== null) {
      window.clearInterval(this.timeblockStatusTimer);
      this.timeblockStatusTimer = null;
    }
    this.pomodoroService?.destroy();
    this.reminderService?.stop();
    this.reminderService = null;
    this.pomodoroService = null;
  }

  async createPrewriteSnapshot(purpose: string, payload: unknown) {
    const path = await this.managedStorage.writeSnapshot(purpose, payload);
    const maxBackupCount = Math.max(10, Math.min(2000, Math.floor(Number(this.settings.maxBackupCount ?? 100) || 100)));
    try { await this.managedStorage.pruneEligibleManagedBackups(new Date(), 10, maxBackupCount); } catch { /* a completed save remains valid if retention cleanup fails */ }
    return path;
  }

  async saveSettings() {
    // This deliberately contains only public cache metadata; plugin settings and
    // queued request bodies can contain TickTick credentials or private text.
    const maxCacheSnapshots = Math.max(0, Math.min(50, Math.floor(Number.isFinite(Number(this.settings.maxCacheSnapshots)) ? Number(this.settings.maxCacheSnapshots) : 5)));
    await this.managedStorage.writePrivateCache(this.cache, maxCacheSnapshots);
    await this.createPrewriteSnapshot("cache", publicCacheMetadata(this.cache));
    await this.saveData({ ...this.settings, cache: publicCacheMetadata(this.cache) });
  }

  async previewLegacyRootBackups() { return this.managedStorage.legacyRootBackups(); }
  async migrateLegacyRootBackups() {
    const result = await this.managedStorage.migrateLegacyRootBackups();
    this.lastManagedReport = `انتقال ریشه: ${result.migrated.length} از ${result.sources.length} فایل.`;
    try { await this.managedStorage.writeReport("legacy-migration", { sourceCount: result.sources.length, migratedCount: result.migrated.length }); } catch { /* migration is already recoverable */ }
    return result;
  }
  managedStorageReport() { return this.lastManagedReport; }
  async latestManagedReport() { return this.managedStorage.latestReport(); }

  private queueTaggedCheckboxImport(file: TFile) {
    const previous = this.checkboxImportTimers.get(file.path);
    if (previous) window.clearTimeout(previous);
    this.checkboxImportTimers.set(file.path, window.setTimeout(() => {
      this.checkboxImportTimers.delete(file.path);
      void this.previewMarkdownSync(true, [file]);
    }, 700));
  }

  async importAllTaggedCheckboxes() {
    await this.previewMarkdownSync();
  }

  async previewMarkdownSync(quiet = false, files?: TFile[]) {
    const result = await this.markdownSync.preview(files);
    if (!quiet) new Notice(`پیش‌نمایش Markdown sync: ایجاد ${result.create}، ارسال ${result.push}، دریافت ${result.pull}، تعارض ${result.conflict}، قرنطینه ${result.quarantine}.`);
    return result;
  }
  async applyMarkdownSync() {
    const result = await this.markdownSync.apply();
    new Notice(`همگام‌سازی اعمال شد: ${result.applied} تغییر. تعارض/قرنطینه: ${result.conflict + result.quarantine}.`);
    return result;
  }
  async openMarkdownSyncConflicts() {
    const conflicts = await this.markdownSync.conflicts();
    if (conflicts.length) {
      const actionable = conflicts.find(conflict => conflict.diff?.conflicts?.length);
      if (actionable) {
        const choice = await new MarkdownConflictModal(this.app, actionable).openAndWait();
        await this.markdownSync.resolve(actionable, choice);
        new Notice("انتخاب شما ثبت شد؛ گزارش در /.ticktick/reports/ ذخیره شد.");
      } else new Notice(`${conflicts.length} مورد Markdown در قرنطینه است؛ جزئیات در گزارش /.ticktick/reports/ ثبت شده است.`);
    }
    if (this.cache.conflicts.length) new PendingMutationConflictModal(this.app, this.cache.conflicts, (operation, choice) => this.resolveQueuedConflict(operation, choice)).open();
    else if (!conflicts.length) new Notice("تعارضی برای مدیریت وجود ندارد.");
    return conflicts;
  }

  private async resolveQueuedConflict(operation: PendingMutation, choice: "retry" | "discard") {
    this.cache.conflicts = this.cache.conflicts.filter(item => item.id !== operation.id);
    if (choice === "retry") this.cache.pending.push({ ...operation, queuedAt: new Date().toISOString() });
    await this.saveSettings();
    await this.refreshLocalSurfaces();
    new Notice(choice === "retry" ? "تغییر دوباره به صف امن همگام‌سازی رفت." : "تغییر محلی از صف تعارض حذف شد.");
  }
  async repairMarkdownBindings() {
    const result = await this.markdownSync.repairLegacyBindings();
    new Notice(`اسکن binding قدیمی تمام شد؛ ${result.quarantine} مورد نیازمند بررسی دستی است.`);
    return result;
  }

  async previewTickTickNotes() {
    const rows = this.noteImport.preview(this.cache.tasks);
    if (rows.length) new NoteImportModal(this.app, this.noteImport, this.cache.tasks).open();
    else new Notice("Note قابل‌انتقال با kind: NOTE در cache پیدا نشد.");
    return rows;
  }
  async importSelectedTickTickNotes(rows: Array<{ note: TickTickNote; path: string; selected?: boolean }>) { return this.noteImport.apply(rows); }

  plannerHost() {
    const plugin = this;
    return {
      app: this.app,
      timeZone: this.settings.timeZone,
      firstWeekday: 6,
      get showCompleted() { return plugin.settings.plannerShowCompleted; },
      tasks: () => this.cache.tasks,
      // This host is called by an explicit toolbar action. Let the central
      // sync layer report an honest success/fallback/error notification.
      refresh: async () => { await this.syncNow(); },
      reschedule: async (task: TickTickTask, day: string, time?: string) => this.markdownSync.bindingForTask(String(task.id)) ? this.markdownSync.rescheduleBoundTask(String(task.id), day) : this.rescheduleTaskFromPlanner(task, day, time),
      unschedule: async (task: TickTickTask) => this.unscheduleTaskFromPlanner(task),
      complete: async (task: TickTickTask) => {
        if (this.markdownSync.bindingForTask(String(task.id))) {
          await this.markdownSync.completeBoundTask(String(task.id));
        } else {
          await this.completeTask(task);
        }
      },
      binding: (task: TickTickTask) => this.markdownSync.bindingForTask(String(task.id)),
      load: async (task: TickTickTask) => this.loadTaskDetails(task),
      edit: async (task: TickTickTask) => this.editTaskFromSurface(task),
      deleteTask: async (task: TickTickTask) => this.deleteTask(task),
      create: async (initial: TaskDraft | Partial<TickTickTask>) => this.createTaskFromSurface(initial),
      updateTask: async (mutation: Partial<TickTickTask>) => this.updateTask(mutation),
      habits: (day: string) => this.cachedHabitsForDay(day),
      checkInHabit: async (habit: TickTickHabit, day: string) => {
        const goal = resolveHabitGoal(habit);
        const current = Number(habit.checkin?.value ?? 0);
        const next = current >= goal ? 0 : Math.min(goal, current + Math.max(1, Number(habit.step ?? 1)));
        return this.checkInHabit(String(habit.id), day, { value: next, goal, status: next >= goal ? 2 : undefined });
      },
      habitWithHistory: (habitId: string, day: string) => this.cachedHabitsWithHistory(day, 28).find(habit => String(habit.id) === habitId),
      // Details panels are cache-only. The normal sync pipeline refreshes this
      // mirror; opening a habit must never create a second web request.
      habitHistory: (habitId: string, from: string, to: string) => this.cachedHabitHistoryRange(habitId, from, to),
      setHabitProgress: async (habit: TickTickHabit, day: string, value: number, goal: number) => this.checkInHabit(String(habit.id), day, { value: Math.max(0, value), goal: Math.max(1, goal), status: value >= goal ? 2 : undefined }),
      loadHabit: async (habit: TickTickHabit) => this.loadHabitDetails(habit),
      showHabits: () => this.settings.plannerShowHabits,
      setShowHabits: async (value: boolean) => { this.settings.plannerShowHabits = value; await this.saveSettings(); },
      openHabitEditor: (habit?: TickTickHabit) => this.openHabitEditor(habit),
      onEditHabit: (habit: TickTickHabit) => { void this.openHabitEditor(habit); },
      savedViews: () => this.settings.savedViews || [],
      saveSavedViews: async (views: SavedView[]) => { this.settings.savedViews = views; await this.saveSettings(); },
      executeBulkOperation: async (taskIds: string[], op: string, params: any) => this.executeBulkOperation(taskIds, op, params),
    };
  }

  projectBoardHost() {
    return {
      app: this.app,
      timeZone: this.settings.timeZone,
      firstWeekday: 6,
      projects: async () => {
        const rawProjects = (this.cache.projects.length ? this.cache.projects : await this.client().listProjects()) ?? [];
        const groupMap = new Map((this.cache.projectGroups ?? []).map(g => [String(g.id), g.name]));
        const baseProjects = rawProjects.map((p: TickTickProject) => {
          const gid = String((p as any).groupId ?? "");
          if (gid && !(p as any).groupName && groupMap.has(gid)) {
            return { ...p, groupName: groupMap.get(gid) } as TickTickProject;
          }
          return p;
        });
        const hasInbox = baseProjects.some((p: TickTickProject) => p.isInbox || String(p.id ?? "").toLowerCase() === "inbox" || p.name === "صندوق ورودی" || p.name === "ورودی");
        if (!hasInbox) {
          const inboxProject: TickTickProject = {
            id: "inbox",
            name: "صندوق ورودی",
            isInbox: true,
            color: "var(--interactive-accent)",
            viewMode: "kanban",
          };
          return [inboxProject, ...baseProjects];
        }
        return baseProjects;
      },
      tagsMeta: () => this.cache.tagsMeta ?? [],
      createProject: (project: Partial<TickTickProject>) => this.client().createProject(project),
      updateProject: (project: Partial<TickTickProject>) => this.client().updateProject(project),
      deleteProject: (projectId: string) => this.client().deleteProject(projectId),
      createTask: (initial: TaskDraft | Partial<TickTickTask>) => this.createTaskFromSurface(initial),
      tasks: () => this.cache.tasks,
      habits: () => this.cache.habits,
      checkInHabit: async (habit: TickTickHabit, day: string) => {
        const goal = resolveHabitGoal(habit);
        const current = Number(habit.checkin?.value ?? 0);
        const next = current >= goal ? 0 : Math.min(goal, current + Math.max(1, Number(habit.step ?? 1)));
        return this.checkInHabit(String(habit.id), day, { value: next, goal, status: next >= goal ? 2 : undefined });
      },
      habitHistory: (habitId: string, from: string, to: string) => this.cachedHabitHistoryRange(habitId, from, to),
      setHabitProgress: async (habit: TickTickHabit, day: string, value: number, goal: number) => this.checkInHabit(String(habit.id), day, { value: Math.max(0, value), goal: Math.max(1, goal), status: value >= goal ? 2 : undefined }),
      renderHabitBlock: async (element: HTMLElement, dashboard?: boolean, dayOverride?: string) => this.renderHabitBlock(element, dashboard, dayOverride),
      openHabitEditor: (habit?: TickTickHabit) => this.openHabitEditor(habit),
      board: async (project: TickTickProject | undefined): Promise<ProjectBoardData> => {
        if (!project) {
          return {
            project: { id: "", name: "بدون پروژه" },
            columns: [],
            tasks: []
          };
        }
        const pid = String(project.id ?? "");
        const isInbox = Boolean(project.isInbox || pid.toLowerCase() === "inbox" || project.name === "صندوق ورودی" || project.name === "ورودی");
        if (isInbox) {
          if (this.cache.projectBoards.inbox) return this.cache.projectBoards.inbox;
          if (this.cache.projectBoards[pid]) return this.cache.projectBoards[pid];
          try {
            const remote = await this.client().projectBoard({ id: "inbox", name: "ورودی" });
            if (remote) return remote;
          } catch {
            // fallback if offline or request fails
          }
          const inboxTasks = this.cache.tasks.filter(t => Boolean(t.isInbox) || String(t.projectId ?? "").toLowerCase() === "inbox" || !t.projectId);
          return {
            project: { id: "inbox", name: project.name || "صندوق ورودی", isInbox: true },
            columns: [{ id: "", name: "ورودی", sortOrder: 0 }],
            tasks: inboxTasks.map(t => ({ ...t, isInbox: true, columnId: "" })),
          };
        }
        return this.cache.projectBoards[pid] ?? await this.client().projectBoard(project as any);
      },
      // This host is called by an explicit toolbar action. Let the central
      // sync layer report an honest success/fallback/error notification.
      refresh: async () => { await this.syncNow(); },
      complete: async (task: TickTickTask) => {
        if (this.markdownSync.bindingForTask(String(task.id))) {
          await this.markdownSync.completeBoundTask(String(task.id));
        } else {
          await this.completeTask(task);
        }
      },
      binding: (task: TickTickTask) => this.markdownSync.bindingForTask(String(task.id)),
      load: async (task: TickTickTask) => this.loadTaskDetails(task),
      edit: async (task: TickTickTask) => this.editTaskFromSurface(task),
      deleteTask: async (task: TickTickTask) => this.deleteTask(task),
      create: async (initial: TaskDraft | Partial<TickTickTask>) => this.createTaskFromSurface(initial),
      updateTask: async (mutation: Partial<TickTickTask>) => this.updateTask(mutation),
      moveToColumn: async (task: TickTickTask, columnId: string) => this.moveTaskToBoardColumn(task, columnId),
      showCompleted: () => this.settings.plannerShowCompleted,
      preferences: () => ({ selected: this.settings.boardLastProjectId, collapsed: this.settings.boardCollapsedGroups, sidebarCollapsed: this.settings.boardSidebarCollapsed, sidebarPreferenceInitialized: this.settings.boardSidebarPreferenceInitialized, smartViewGrouping: this.settings.boardSmartViewGrouping }),
      savePreferences: async (value: { selected: string; collapsed: string[]; sidebarCollapsed: boolean; sidebarPreferenceInitialized?: boolean; smartViewGrouping?: string }) => { this.settings.boardLastProjectId = value.selected; this.settings.boardCollapsedGroups = value.collapsed; this.settings.boardSidebarCollapsed = value.sidebarCollapsed; this.settings.boardSidebarPreferenceInitialized = value.sidebarPreferenceInitialized ?? true; if (value.smartViewGrouping) this.settings.boardSmartViewGrouping = value.smartViewGrouping; await this.saveSettings(); },
      savedViews: () => this.settings.savedViews || [],
      saveSavedViews: async (views: SavedView[]) => { this.settings.savedViews = views; await this.saveSettings(); },
      executeBulkOperation: async (taskIds: string[], op: string, params: any) => this.executeBulkOperation(taskIds, op, params),
    };
  }

  timelineHost() {
    return {
      app: this.app,
      timeZone: this.settings.timeZone,
      firstWeekday: 6,
      projects: async () => this.cache.projects.length ? this.cache.projects : this.client().listProjects(),
      tasks: () => this.cache.tasks,
      refresh: async () => { await this.syncNow(); },
      rescheduleRange: async (task: TickTickTask, newStart: string | null, newDue: string | null) => this.rescheduleTaskRange(task, newStart, newDue),
      complete: async (task: TickTickTask) => {
        if (this.markdownSync.bindingForTask(String(task.id))) {
          await this.markdownSync.completeBoundTask(String(task.id));
        } else {
          await this.completeTask(task);
        }
      },
      edit: async (task: TickTickTask) => this.editTaskFromSurface(task),
      load: async (task: TickTickTask) => this.loadTaskDetails(task),
      showCompleted: () => this.settings.plannerShowCompleted,
      savedViews: () => this.settings.savedViews || [],
      saveSavedViews: async (views: SavedView[]) => { this.settings.savedViews = views; await this.saveSettings(); },
      executeBulkOperation: async (taskIds: string[], op: string, params: any) => this.executeBulkOperation(taskIds, op, params),
    };
  }

  weeklyReviewHost() {
    return {
      app: this.app,
      timeZone: this.settings.timeZone,
      firstWeekday: 6,
      tasks: () => this.cache.tasks,
      savedAt: () => this.cache.savedAt,
      projects: async () => this.cache.projects.length ? this.cache.projects : this.client().listProjects(),
      executeBulkOperation: async (taskIds: string[], op: string, params: any) => this.executeBulkOperation(taskIds, op, params),
      refresh: async () => { await this.syncNow(); },
      load: async (task: TickTickTask) => this.loadTaskDetails(task),
      edit: async (task: TickTickTask) => this.editTaskFromSurface(task),
      deleteTask: async (task: TickTickTask) => this.deleteTask(task),
      complete: async (task: TickTickTask) => {
        if (this.markdownSync.bindingForTask(String(task.id))) {
          await this.markdownSync.completeBoundTask(String(task.id));
        } else {
          await this.completeTask(task);
        }
      },
    };
  }

  eisenhowerMatrixHost() {
    return {
      app: this.app,
      timeZone: this.settings.timeZone,
      tasks: () => this.cache.tasks,
      projects: async () => this.cache.projects.length ? this.cache.projects : this.client().listProjects(),
      savedAt: () => this.cache.savedAt,
      refresh: async () => { await this.syncNow(); },
      updateTask: async (mutation: Partial<TickTickTask>) => this.updateTask(mutation),
      createTask: async (initial: Partial<TickTickTask>) => this.createTaskFromSurface(initial),
      complete: async (task: TickTickTask) => {
        if (this.markdownSync.bindingForTask(String(task.id))) {
          await this.markdownSync.completeBoundTask(String(task.id));
        } else {
          await this.completeTask(task);
        }
      },
      load: async (task: TickTickTask) => this.loadTaskDetails(task),
      edit: async (task: TickTickTask) => this.editTaskFromSurface(task),
      deleteTask: async (task: TickTickTask) => this.deleteTask(task),
      executeBulkOperation: async (taskIds: string[], op: string, params: any) => this.executeBulkOperation(taskIds, op, params),
      quadrantConfigs: () => this.settings.eisenhowerQuadrants || {},
      saveQuadrantConfigs: async (configs: BridgeSettings["eisenhowerQuadrants"]) => {
        this.settings.eisenhowerQuadrants = configs || {};
        await this.saveSettings();
      },
    };
  }

  timeblockingPlannerHost() {
    return {
      app: this.app,
      timeZone: this.settings.timeZone,
      tasks: () => this.cache.tasks,
      projects: async () => this.cache.projects.length ? this.cache.projects : this.client().listProjects(),
      savedAt: () => this.cache.savedAt,
      refresh: async () => { await this.syncNow(); },
      updateTask: async (mutation: Partial<TickTickTask>) => this.updateTask(mutation),
      createTask: async (initial: Partial<TickTickTask>) => this.createTaskFromSurface(initial),
      complete: async (task: TickTickTask) => {
        if (this.markdownSync.bindingForTask(String(task.id))) {
          await this.markdownSync.completeBoundTask(String(task.id));
        } else {
          await this.completeTask(task);
        }
      },
      load: async (task: TickTickTask) => this.loadTaskDetails(task),
      edit: async (task: TickTickTask) => this.editTaskFromSurface(task),
      deleteTask: async (task: TickTickTask) => this.deleteTask(task),
      executeBulkOperation: async (taskIds: string[], op: string, params: any) => this.executeBulkOperation(taskIds, op, params),
    };
  }

  activityHeatmapHost() {
    return {
      tasks: () => this.cache.tasks,
      habits: () => this.cache.habits,
      habitCheckins: () => this.cache.habitCheckins,
      focusHistory: () => Array.isArray(this.settings.focusHistory) ? this.settings.focusHistory : [],
      timeZone: this.settings.timeZone,
      refresh: async () => { await this.syncNow(); },
    };
  }

  queryBlockHost() {
    return {
      app: this.app,
      tasks: () => this.cache.tasks,
      projects: () => this.cache.projects,
      timeZone: this.settings.timeZone,
      edit: (task: TickTickTask) => { void this.editTaskFromSurface(task); },
      load: async (task: TickTickTask) => this.loadTaskDetails(task),
      complete: async (task: TickTickTask) => {
        if (this.markdownSync.bindingForTask(String(task.id))) {
          await this.markdownSync.completeBoundTask(String(task.id));
        } else {
          await this.completeTask(task);
        }
      },
      updateTask: async (mutation: Partial<TickTickTask> & { id: string }) => this.updateTask(mutation),
    };
  }

  private async importTaggedCheckboxes(file: TFile, quiet = false) {
    const tag = this.settings.checkboxImportTag.trim().replace(/^#/, "") || "ticktick";
    const tagPattern = new RegExp(`(^|\\s)#${escapeRegExp(tag)}(?=\\s|$)`, "i");
    const markerPattern = /\s*<!--\s*ticktick-bridge:([^\s>]+)\s*-->/i;
    const original = await this.app.vault.read(file);
    const lines = original.split(/\r?\n/);
    let changed = false;
    let imported = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const task = line.match(/^(\s*(?:[-*+] |\d+\. )\[ \]\s+)(.+)$/);
      if (!task || !tagPattern.test(task[2]) || markerPattern.test(task[2])) continue;
      const scheduled = checkboxSchedule(task[2].replace(tagPattern, "$1"), todayInZone(this.settings.timeZone));
      const title = scheduled.title;
      if (!title) continue;
      const marker = crypto.randomUUID();
      const projectId = scheduled.dueDate ? await this.scheduledCheckboxProjectId() : "inbox";
      const payload = toTaskPayload({ title, projectId, dueDate: scheduled.dueDate }, this.settings.timeZone);
      await this.createTask(payload);
      lines[index] = `${line} <!-- ticktick-bridge:${marker} -->`;
      changed = true;
      imported++;
    }
    if (changed) await this.app.vault.modify(file, lines.join("\n"));
    if (imported && !quiet) new Notice(`${imported} چک‌باکس به TickTick اضافه شد.`);
    return imported;
  }

  private async scheduledCheckboxProjectId() {
    if (this.settings.scheduledCheckboxProjectId) return this.settings.scheduledCheckboxProjectId;
    const cached = this.cache.tasks.find(task => String(task.projectName ?? "").trim() === "اقدام" && task.projectId);
    if (cached?.projectId) return cached.projectId;
    const projects = await this.client().listProjects();
    const action = projects.find((project: { name?: string }) => String(project.name ?? "").trim() === "اقدام");
    if (!action?.id) throw new Error("لیست «اقدام» در TickTick پیدا نشد.");
    this.settings.scheduledCheckboxProjectId = action.id;
    await this.saveSettings();
    return action.id;
  }

  configureAutomaticSync() {
    if (this.syncTimer !== null) window.clearTimeout(this.syncTimer);
    this.syncTimer = null;
    const seconds = Number(this.settings.syncIntervalSeconds);
    const legacyMinutes = Number(this.settings.syncIntervalMinutes);
    const delay = Number.isFinite(seconds) && seconds >= 30 ? seconds * 1_000 : Number.isFinite(legacyMinutes) && legacyMinutes >= 1 ? legacyMinutes * 60_000 : 0;
    if (!delay) return;
    this.syncTimer = window.setTimeout(async () => {
      this.syncTimer = null;
      try {
        await this.syncNow({ quiet: true, scheduled: true });
      } finally {
        // Start the next countdown only after this sync attempt has ended.
        this.configureAutomaticSync();
      }
    }, delay);
  }

  configureRibbonIcons() {
    this.ribbonIcons.forEach(icon => icon.remove());
    this.ribbonIcons = [];
    if (!this.settings.showRibbonIcons) return;
    this.ribbonIcons.push(
      this.addRibbonIcon("check-square", "TickTick Bridge: تسک‌های امروز", () => this.openTodayView()),
      this.addRibbonIcon("activity", "TickTick Bridge: عادت‌های امروز", () => this.openHabitView()),
      this.addRibbonIcon("calendar", "TickTick Bridge: تقویم و برنامه‌ریزی", () => void this.openPlannerView()),
      this.addRibbonIcon("kanban-square", "TickTick Bridge: برد پروژه‌ها و نماهای هوشمند", () => void this.openProjectBoardView()),
      this.addRibbonIcon("calendar-range", "TickTick Bridge: تایم‌لاین و گانت پروژه‌ها", () => void this.openTimelineView()),
    );
  }

  configureSyncRibbonIcon() {
    this.syncRibbonIcon?.remove();
    this.syncRibbonIcon = this.addRibbonIcon("arrow-down-up", "TickTick Bridge: همگام‌سازی با TickTick", () => void this.syncNow());
    this.syncRibbonIcon.addClass("ticktick-bridge-sync-ribbon");
    this.setSyncRibbonState(false);
  }

  configurePanelMenuRibbonIcon() {
    this.panelMenuRibbonIcon?.remove();
    this.panelMenuRibbonIcon = this.addRibbonIcon("layout-dashboard", "TickTick Bridge: باز کردن پنل‌ها", event => this.showPanelMenu(event));
    this.panelMenuRibbonIcon.addClass("ticktick-bridge-panel-menu-ribbon");
  }

  private showPanelMenu(event: MouseEvent) {
    const menu = new Menu();
    const menuDom = (menu as any).dom as HTMLElement | undefined;
    menuDom?.addClass("ticktick-bridge-panel-menu");
    menuDom?.setAttribute("dir", "rtl");

    // Prevent Obsidian's internal ME(this.scrollEl) from auto-scrolling on mousemove
    const stopAutoScroll = (e: MouseEvent) => {
      e.stopImmediatePropagation();
    };
    menuDom?.addEventListener("mousemove", stopAutoScroll, { capture: true });
    const preScrollEl = (menu as any).scrollEl as HTMLElement | undefined;
    preScrollEl?.addEventListener("mousemove", stopAutoScroll, { capture: true });

    // ── 1. Quick Add & Actions ──
    menu.addItem(item => {
      item.setTitle("افزودن تسک جدید").setIcon("plus").onClick(() => void this.createTaskFromSurface());
      (item as any).dom?.addClass("ticktick-menu-item-cta");
    });
    menu.addItem(item => {
      item.setTitle("ثبت سریع با زبان طبیعی").setIcon("zap").onClick(() => void this.openQuickCaptureModal());
    });
    menu.addItem(item => {
      item.setTitle("بریفینگ صبحگاهی و اهداف روز").setIcon("sun").onClick(() => void this.openMorningBriefing());
    });
    menu.addItem(item => {
      item.setTitle("تایمر تمرکز عمیق (پومودورو)").setIcon("timer").onClick(() => void this.openPomodoroModal());
    });

    menu.addSeparator();

    // ── 2. Primary Workspace Views (Aligned 1:1 with Workspace Header Tabs) ──
    menu.addItem(item => item.setTitle("کانبان (برد پروژه‌ها)").setIcon("kanban-square").onClick(() => void this.openProjectBoardView()));
    menu.addItem(item => item.setTitle("تقویم و برنامه‌ریزی").setIcon("calendar").onClick(() => void this.openPlannerView()));
    menu.addItem(item => item.setTitle("ماتریس آیزنهاور").setIcon("grid").onClick(() => void this.openEisenhowerMatrixView()));
    menu.addItem(item => item.setTitle("زمان‌بندی و بلوک‌های روزانه").setIcon("clock").onClick(() => void this.openTimeblockingPlannerView()));
    menu.addItem(item => item.setTitle("تایم‌لاین و گانت پروژه‌ها").setIcon("calendar-range").onClick(() => void this.openTimelineView()));
    menu.addItem(item => item.setTitle("مرور هفتگی و پیشرفت").setIcon("check-check").onClick(() => void this.openWeeklyReviewView()));
    menu.addItem(item => item.setTitle("نقشه فعالیت (هیت‌مپ سالانه)").setIcon("flame").onClick(() => void this.openActivityHeatmapView()));

    menu.addSeparator();

    // ── 3. Daily Panels ──
    menu.addItem(item => item.setTitle("تسک‌های امروز").setIcon("check-square").onClick(() => void this.openTodayView()));
    menu.addItem(item => item.setTitle("عادت‌های امروز").setIcon("activity").onClick(() => void this.openHabitView()));

    menu.addSeparator();

    // ── 4. Control, Sync & Tools ──
    menu.addItem(item => item.setTitle("مرکز همگام‌سازی و تعارض‌ها").setIcon("arrow-down-up").onClick(() => void this.openControlPage("sync")));
    menu.addItem(item => item.setTitle("پیش‌نمایش انتقال یادداشت‌ها (Notes)").setIcon("file-down").onClick(() => void this.openControlPage("notes")));
    menu.addItem(item => item.setTitle("مرور و پیش‌نمایش عادت‌های محلی").setIcon("sparkles").onClick(() => void this.openLocalHabitReviewModal()));
    menu.addItem(item => item.setTitle("چک‌لیست‌های تسک (فقط‌خواندنی)").setIcon("list-checks").onClick(() => void this.openControlPage("checklists")));
    menu.addItem(item => item.setTitle("آخرین گزارش و پشتیبان‌گیری (Backup)").setIcon("shield-check").onClick(() => void this.openControlPage("reports")));

    menu.showAtMouseEvent(event);
    const postDom = (menu as any).dom as HTMLElement | undefined;
    postDom?.addClass("ticktick-bridge-panel-menu");
    postDom?.setAttribute("dir", "rtl");

    const postScrollEl = (menu as any).scrollEl as HTMLElement | undefined;
    postDom?.addEventListener("mousemove", stopAutoScroll, { capture: true });
    postScrollEl?.addEventListener("mousemove", stopAutoScroll, { capture: true });

    if (postScrollEl) {
      postScrollEl.scrollTop = 0;
    }

    if (postDom) {
      const vh = window.innerHeight;
      const margin = 16;
      const rect = postDom.getBoundingClientRect();
      if (rect.top < margin) {
        postDom.style.top = `${margin}px`;
      } else if (rect.bottom > vh - margin) {
        const targetTop = Math.max(margin, vh - margin - rect.height);
        postDom.style.top = `${targetTop}px`;
      }
    }
  }

  private setSyncRibbonState(syncing: boolean) {
    if (!this.syncRibbonIcon) return;
    setIcon(this.syncRibbonIcon, syncing ? "loader-circle" : "arrow-down-up");
    this.syncRibbonIcon.toggleClass("is-syncing", syncing);
    this.syncRibbonIcon.setAttribute("aria-label", syncing ? "TickTick Bridge: در حال همگام‌سازی…" : "TickTick Bridge: همگام‌سازی با TickTick");
  }

  async syncNow({ quiet = false, scheduled = false }: { quiet?: boolean; scheduled?: boolean } = {}) {
    // An interval may fire again while a slow TickTick request is still in
    // flight.  Allowing those runs to overlap can apply an older response
    // after a newer one and needlessly redraw the page.
    if (this.syncInProgress) {
      if (!quiet) new Notice("همگام‌سازی TickTick همین حالا در حال انجام است.");
      return;
    }
    if (Date.now() < this.rateLimitedUntil) {
      if (!quiet) new Notice(`TickTick موقتاً درخواست‌ها را محدود کرده است. ارسال تغییرهای صف‌شده حدود ${this.rateLimitWaitSeconds()} ثانیهٔ دیگر دوباره تلاش می‌شود.`);
      return;
    }
    this.syncInProgress = true;
    this.setSyncRibbonState(true);
    try {
      if (!this.settings.apiToken?.trim()) {
        this.authStatus = "needs_auth";
        this.lastAuthErrorMessage = "توکن API وارد نشده است.";
        if (!quiet) new Notice("⚠️ نیاز به اتصال مجدد: لطفاً ابتدا API Token را در تنظیمات افزونه وارد کنید.", 8000);
        return;
      }
      if (!navigator.onLine) {
        if (!quiet) new Notice("آفلاین هستید؛ از نسخهٔ کش محلی استفاده می‌شود.");
        await this.refreshLocalSurfaces();
        return;
      }
      const day = todayInZone(this.settings.timeZone);
      // A queued write that is being rate-limited must not be followed by a
      // second burst of project-data reads. The optimistic cache is already
      // current for the user action, so leave it visible and retry later.
      const pendingFlushed = await this.flushPendingMutations();
      if (!pendingFlushed) {
        if (!quiet) new Notice("تغییرها در صف امن همگام‌سازی ماندند؛ TickTick فعلاً درخواست تازه نمی‌پذیرد.");
        return;
      }
      const refreshed = await this.refreshCacheFromTickTick(day, !scheduled);
      this.authStatus = "connected";
      this.lastAuthErrorMessage = undefined;
      const tasks = this.cachedTasksForDay(day);
      const habits = this.cachedHabitsForDay(day);
      await this.refreshLocalSurfaces();
      if (!quiet && !refreshed.tasksFresh) {
        new Notice("فهرست تسک‌ها از TickTick دریافت نشد؛ تسک‌های کش هنوز به‌روز نیستند. نشست وب را در تنظیمات بررسی کن و دوباره همگام‌سازی بزن.");
      } else if (!quiet && refreshed.remote) {
        const notes = this.cache.tasks.filter(task => String(task.kind ?? "").toUpperCase() === "NOTE").length;
        new Notice(`همگام‌سازی کامل شد: ${this.cache.projects.length} لیست، ${this.cache.tasks.length} رکورد (${notes} Note) و ${habits.length} عادت امروز.`);
      } else if (!quiet) {
        new Notice("نسخهٔ محلی آماده است؛ TickTick دادهٔ تازه‌ای برنگرداند. اتصال وب را در تنظیمات بررسی کن.");
      }
    } catch (error) {
      if (this.isRateLimitError(error)) {
        this.deferForRateLimit(error);
        await this.saveSettings();
      }
      if (this.isAuthError(error)) {
        this.authStatus = "needs_auth";
        this.lastAuthErrorMessage = error instanceof Error ? error.message : "خطای احراز هویت";
        new Notice("⚠️ خطای احراز هویت TickTick: نشست یا توکن شما منقضی یا نامعتبر است. لطفاً وارد تنظیمات افزونه شده و مجدداً لاگین کنید یا توکن جدید ثبت نمایید.", 10000);
      } else if (!quiet) {
        new Notice(error instanceof Error ? error.message : "همگام‌سازی TickTick ناموفق بود.");
      }
    } finally {
      this.setSyncRibbonState(false);
      this.syncInProgress = false;
      if (!scheduled) this.configureAutomaticSync();
    }
  }

  private hasCache() { return Boolean(this.cache.savedAt); }

  /** Re-render every open local surface after a cache mutation. This deliberately
   * performs no TickTick request, so a drag in week/month is immediately
   * reflected in daily-note blocks, boards and other open views. */
  private async refreshLocalSurfaces() {
    this.habitCheckinCache.clear();
    for (const [element, day] of this.taskBlocks) {
      if (!element.isConnected) {
        this.taskBlocks.delete(element);
        this.taskBlockSignatures.delete(element);
        continue;
      }
      const signature = this.taskBlockSignature(day);
      if (this.taskBlockSignatures.get(element) !== signature) {
        await this.renderTodayBlock(element, day);
        this.taskBlockSignatures.set(element, signature);
      }
    }
    for (const [element, context] of this.habitBlocks) {
      if (!element.isConnected) {
        this.habitBlocks.delete(element);
        this.habitBlockSignatures.delete(element);
        this.dashboardStates.delete(element);
        continue;
      }
      const signature = this.habitBlockSignature(element, context);
      if (this.habitBlockSignatures.get(element) !== signature) {
        await this.renderHabitBlock(element, context.dashboard, context.day);
        this.habitBlockSignatures.set(element, signature);
      }
    }
    for (const type of [VIEW_TYPE, HABIT_VIEW_TYPE, PLANNER_VIEW_TYPE, PROJECT_BOARD_VIEW_TYPE, TIMELINE_VIEW_TYPE, WEEKLY_REVIEW_VIEW_TYPE, EISENHOWER_MATRIX_VIEW_TYPE, TIMEBLOCK_PLANNER_VIEW_TYPE, HEATMAP_VIEW_TYPE]) {
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        const view = leaf.view as unknown as { render?: () => Promise<void> | void };
        if (typeof view.render === "function") await view.render();
      }
      }
    this.updateTimeblockStatusBar();
  }

  private taskBlockSignature(day?: string) {
    const targetDay = day ?? todayInZone(this.settings.timeZone);
    return JSON.stringify(this.cachedTasksForDay(targetDay));
  }

  private habitBlockSignature(element: HTMLElement, context: { dashboard: boolean; day?: string }) {
    const today = todayInZone(this.settings.timeZone);
    const state = context.dashboard ? this.dashboardStates.get(element) ?? { day: context.day ?? today, mode: "day" as DashboardMode } : null;
    const day = state?.day ?? context.day ?? today;
    const historyDays = state?.mode === "week" ? 7 : state?.mode === "month" ? 30 : state?.mode === "stats" ? 28 : 1;
    const habits = context.dashboard ? this.cachedHabitsWithHistory(day, historyDays) : this.cachedHabitsForDay(day);
    return JSON.stringify({ day, mode: state?.mode, habits });
  }

  cacheSnapshotTime() {
    if (!this.cache.savedAt) return "";
    const value = new Date(this.cache.savedAt);
    return Number.isNaN(value.getTime()) ? "" : new Intl.DateTimeFormat("fa-IR-u-ca-persian", { dateStyle: "medium", timeStyle: "short" }).format(value);
  }

  cacheConflictCount() { return this.cache.conflicts.length; }
  cachedProjectsCount() { return this.cache?.projects?.length ?? 0; }
  cachedTasksCount() { return this.cache?.tasks?.length ?? 0; }

  private async refreshCacheFromTickTick(today: string, refreshRemoteMetadata = false) {
    const client = this.client();
    const cacheAvailable = this.hasCache();
    // Once a full mirror exists, the web batch feed is sufficient for normal
    // task refreshes. Re-reading projects, habits and sections through the
    // token API every 30 seconds is both redundant and likely to trigger a
    // 429. The token API remains the source for first-run hydration, manual sync,
    // and whenever the web feed is expired or unavailable.
    const webTasks = await this.webOpenTasks();
    const shouldRefreshProjects = !cacheAvailable || refreshRemoteMetadata || (webTasks === null && (Date.now() - this.lastFullOfficialSync > 60_000));
    // A scheduled refresh intentionally uses the local project catalogue to
    // keep TickTick's request volume low. An explicit Sync, however, must
    // discover projects created, renamed, or removed in TickTick itself.
    const projects = (!cacheAvailable || refreshRemoteMetadata || shouldRefreshProjects) ? await client.listProjects() : this.cache.projects;
    let habits = (!cacheAvailable || refreshRemoteMetadata || shouldRefreshProjects || !this.cache.habits.length) ? await client.listHabits() : this.cache.habits;
    const sections = cacheAvailable ? [] : await client.listHabitSections();
    const projectBoards: Record<string, ProjectBoardData> = {};
    const taskIndex = new Map<string, TickTickTask>();

    if (shouldRefreshProjects) {
      this.lastFullOfficialSync = Date.now();
      const cachedDetails = new Map<string, TickTickTask>(this.cache.tasks.filter(t => t?.id).map(t => [String(t.id), t]));
      const boardResults = await Promise.all(
        projects.map(async (project: TickTickProject) => {
          try {
            const data = await client.getProjectData(project.id);
            return normalizeProjectData(data, project);
          } catch {
            return this.cache.projectBoards[String(project.id)] ?? null;
          }
        })
      );
      for (const board of boardResults) {
        if (!board) continue;
        const pid = String(board.project.id);
        projectBoards[pid] = board;
        for (const task of board.tasks ?? []) {
          const key = `${String(task?.projectId ?? pid)}:${String(task?.id ?? "")}`;
          const cachedTask = cachedDetails.get(String(task.id));
          const merged = mergeTaskDetails(cachedTask, task) as TickTickTask;
          if (task?.id) taskIndex.set(key, merged);
        }
      }
      try {
        const inbox = normalizeProjectData(await client.getProjectData("inbox"), { id: "inbox", name: "ورودی" });
        inbox.tasks = inbox.tasks.map((task: TickTickTask) => ({ ...task, isInbox: true, projectName: "ورودی" }));
        projectBoards.inbox = inbox;
        for (const task of inbox.tasks) {
          const key = `${String(task.projectId ?? "inbox")}:${String(task.id ?? "")}`;
          const cachedTask = cachedDetails.get(String(task.id));
          const merged = mergeTaskDetails(cachedTask, task) as TickTickTask;
          if (task?.id) taskIndex.set(key, merged);
        }
      } catch {
        if (this.cache.projectBoards.inbox) {
          projectBoards.inbox = this.cache.projectBoards.inbox;
          for (const task of projectBoards.inbox.tasks ?? []) {
            const key = `${String(task.projectId ?? "inbox")}:${String(task.id ?? "")}`;
            if (task?.id) taskIndex.set(key, task);
          }
        }
      }
    } else {
      for (const task of this.cache.tasks) {
        const key = `${String(task?.projectId ?? "")}:${String(task?.id ?? "")}`;
        if (task?.id) taskIndex.set(key, task);
      }
      for (const project of projects) {
        const projectId = String(project.id);
        const cachedBoard = this.cache.projectBoards[projectId];
        if (!cachedBoard) continue;
        const board = { ...cachedBoard, project: { ...cachedBoard.project, ...project } };
        projectBoards[projectId] = board;
        for (const task of board.tasks ?? []) {
          const key = `${String(task?.projectId ?? projectId)}:${String(task?.id ?? "")}`;
          if (task?.id) taskIndex.set(key, mergeTaskDetails(task, taskIndex.get(key)) as TickTickTask);
        }
      }
      const missingProject = projects.find((project: TickTickProject) => !projectBoards[String(project.id)]);
      if (missingProject) {
        try {
          const board = normalizeProjectData(await client.getProjectData(missingProject.id), missingProject);
          projectBoards[String(board.project.id)] = board;
          for (const task of board.tasks) {
            const key = `${String(task?.projectId ?? missingProject.id)}:${String(task?.id ?? "")}`;
            taskIndex.set(key, mergeTaskDetails(taskIndex.get(key), task) as TickTickTask);
          }
        } catch { /* ignore */ }
      }
      if (!projectBoards.inbox && !this.cache.tasks.some(task => String(task?.projectId ?? "").toLowerCase() === "inbox")) {
        try {
          const inbox = normalizeProjectData(await client.getProjectData("inbox"), { id: "inbox", name: "ورودی" });
          inbox.tasks = inbox.tasks.map((task: TickTickTask) => ({ ...task, isInbox: true, projectName: "ورودی" }));
          projectBoards.inbox = inbox;
          for (const task of inbox.tasks) taskIndex.set(`${String(task.projectId ?? "inbox")}:${String(task.id ?? "")}`, task);
        } catch { /* ignore */ }
      }
    }

    let tasks: TickTickTask[];
    if (webTasks !== null) {
      tasks = reconcileOpenTasks([...taskIndex.values()], webTasks) as TickTickTask[];
    } else {
      tasks = [...taskIndex.values()].filter(task => Number(task?.status ?? 0) === 0);
    }

    // Fetch recently completed tasks from the TickTick web API when available,
    // and keep completed tasks in cache so Completed view, Kanban, Calendar,
    // Timeline, Heatmap, and Weekly Review can actually display them.
    const openIds = new Set(tasks.map(task => String(task.id)));
    const hasCompletedHistory = this.cache.tasks.some(task => Number(task.status ?? 0) === 2);
    const shouldFetchFullHistory = !cacheAvailable || refreshRemoteMetadata || !hasCompletedHistory;
    const webCompleted = await this.webCompletedTasks(shouldFetchFullHistory ? 365 : 90, shouldFetchFullHistory ? 500 : 100);
    const completedById = new Map<string, TickTickTask>();
    for (const prev of this.cache.tasks) {
      if (prev?.id && Number(prev.status ?? 0) === 2 && !openIds.has(String(prev.id))) {
        completedById.set(String(prev.id), prev);
      }
    }
    if (webCompleted) {
      for (const done of webCompleted) {
        if (!done?.id || openIds.has(String(done.id))) continue;
        completedById.set(String(done.id), mergeTaskDetails(completedById.get(String(done.id)), done) as TickTickTask);
      }
    }
    const mergedCompleted = [...completedById.values()]
      .sort((a, b) => String(b.completedTime ?? b.dueDate ?? "").localeCompare(String(a.completedTime ?? a.dueDate ?? "")))
      .slice(0, 500);
    tasks = [...tasks, ...mergedCompleted];

    for (const [projectId, board] of Object.entries(projectBoards)) {
      const prior = new Map<string, TickTickTask>((board.tasks ?? []).map((task: TickTickTask) => [String(task.id), task]));
      board.tasks = tasks
        .filter(task => projectId === "inbox" ? Boolean(task.isInbox) : String(task?.projectId ?? "") === projectId)
        .map(task => mergeTaskDetails(prior.get(String(task.id)), task) as TickTickTask);
    }
    const activeHabits = habits.filter((habit: { status?: number }) => habit.status === undefined || habit.status === 0);
    const checkins: Record<string, CachedHabitCheckin[]> = { ...this.cache.habitCheckins };

    // 1. The web feed is queried if an unofficial web session exists.
    const hasCachedCheckins = Object.keys(checkins).length > 0;
    const webHistoryDays = (!cacheAvailable || refreshRemoteMetadata || !hasCachedCheckins) ? 365 : 91;
    const webCheckins = await this.webHabitCheckins(activeHabits.map((habit: { id: string }) => habit.id), today, webHistoryDays);

    // 2. If web checkins are unavailable (session expired/absent), or on full/manual sync,
    // or if the local cache has no checkins yet: fetch reliably from the official Token API.
    const shouldFetchOfficialCheckins = !cacheAvailable || refreshRemoteMetadata || !hasCachedCheckins || (webCheckins === null);

    if (shouldFetchOfficialCheckins && activeHabits.length) {
      const historyRangeDays = (!cacheAvailable || refreshRemoteMetadata || !hasCachedCheckins) ? 365 : 14;
      const fromDay = shiftIsoDay(today, -historyRangeDays);
      try {
        const officialDocuments = await client.getHabitCheckins(activeHabits.map((habit: { id: string }) => habit.id), fromDay, today);
        for (const document of officialDocuments ?? []) {
          const habitId = String(document?.habitId ?? "");
          if (!habitId) continue;
          const existing = checkins[habitId] ?? [];
          const byStamp = new Map(existing.map(entry => [Number(entry.stamp), entry]));
          for (const entry of (document.checkins ?? [])) {
            const stamp = Number(entry.stamp);
            if (Number.isFinite(stamp)) {
              byStamp.set(stamp, {
                stamp,
                value: Number(entry.value ?? 0),
                goal: Number(entry.goal ?? 1),
                status: Number(entry.status ?? 0)
              });
            }
          }
          checkins[habitId] = [...byStamp.values()].sort((a, b) => b.stamp - a.stamp);
        }
      } catch (err) {
        console.warn("[TickTick Bridge] Error fetching habit checkins via token API:", err);
      }
    }

    // 3. If web checkins succeeded, merge them as well (freshest for today)
    if (webCheckins) {
      for (const [habitId, entries] of webCheckins) {
        const existing = checkins[habitId] ?? [];
        const byStamp = new Map(existing.map(entry => [Number(entry.stamp), entry]));
        for (const entry of entries) {
          const stamp = Number(entry.stamp);
          if (Number.isFinite(stamp)) {
            byStamp.set(stamp, {
              stamp,
              value: Number(entry.value ?? 0),
              goal: Number(entry.goal ?? 1),
              status: Number(entry.status ?? 0)
            });
          }
        }
        checkins[habitId] = [...byStamp.values()].sort((a, b) => b.stamp - a.stamp);
      }
    }
    const sectionNames = new Map(sections.map((section: { id: string; name: string }) => [section.id, section.name]));
    this.cache = {
      savedAt: new Date().toISOString(),
      tasks,
      projects,
      projectBoards,
      habits: activeHabits.map((habit: TickTickHabit) => ({
        ...habit,
        goal: resolveHabitGoal(habit),
        sectionName: sectionNames.get(habit.sectionId) ?? habit.sectionName ?? "بدون دسته"
      })),
      habitCheckins: checkins,
      tagsMeta: this.cache.tagsMeta,
      projectGroups: this.cache.projectGroups,
      remoteFilters: this.cache.remoteFilters,
      pending: this.cache.pending,
      conflicts: this.cache.conflicts,
      rateLimitedUntil: 0,
    };
    this.rateLimitedUntil = 0;
    await this.saveSettings();
    bridgeEvents.emit("sync:complete", { timestamp: new Date().toISOString() });
    const tasksFresh = webTasks !== null || shouldRefreshProjects;
    return { remote: webTasks !== null || webCheckins !== null || shouldRefreshProjects || !cacheAvailable, tasksFresh };
  }

  private async runMutation(type: PendingMutation["type"], payload: PendingMutation["payload"], originElement?: HTMLElement) {
    const operation = { id: crypto.randomUUID(), type, payload, queuedAt: new Date().toISOString() } as PendingMutation;
    const execute = async () => {
      const client = this.client();
      if (type === "create") return client.createTask(payload);
      if (type === "update") {
        const updatePayload = payload as Partial<TickTickTask> & { id: string };
        const prior = this.cache.tasks.find(t => String(t.id) === String(updatePayload.id));
        if (updatePayload.projectId && prior?.projectId && String(updatePayload.projectId) !== String(prior.projectId)) {
          try {
            await (client as any).moveTask(String(prior.projectId), String(updatePayload.projectId), String(updatePayload.id));
          } catch {
            // fallback if moveTask endpoint is unsupported or fails
          }
        }
        return client.updateTask(payload);
      }
      if (type === "complete") {
        const p = payload as { projectId?: string; id?: string };
        return client.completeTask(String(p.projectId ?? ""), String(p.id ?? ""));
      }
      if (type === "delete") {
        const p = payload as { projectId?: string; id?: string };
        return client.deleteTask(String(p.projectId ?? ""), String(p.id ?? ""));
      }
      const p = payload as { habitId: string; day: string; checkin?: { value?: number; goal?: number; status?: number } };
      return client.checkInHabit(p.habitId, p.day, p.checkin);
    };
    const applyLocal = (completedRecurring?: TickTickTask) => {
      if (type === "create") {
        const p = payload as Partial<TickTickTask>;
        const task: TickTickTask = {
          id: `offline-${operation.id}`,
          projectId: String(p.projectId ?? ""),
          title: String(p.title ?? "بدون عنوان"),
          status: 0,
          ...p
        };
        this.cache.tasks.push(task);
        const board = this.cache.projectBoards[task.projectId];
        if (board) board.tasks = [...(board.tasks ?? []), task];
        bridgeEvents.emit("task:created", { task });
      }
      if (type === "update") {
        const updatePayload = payload as Partial<TickTickTask> & { id: string };
        const prior = this.cache.tasks.find(task => String(task.id) === String(updatePayload.id));
        const priorProjectId = prior?.projectId;
        this.cache.tasks = this.cache.tasks.map(task => String(task.id) === String(updatePayload.id) ? { ...task, ...updatePayload } : task);
        if (updatePayload.projectId && priorProjectId && String(updatePayload.projectId) !== String(priorProjectId)) {
          const oldBoard = this.cache.projectBoards[priorProjectId];
          if (oldBoard) {
            oldBoard.tasks = (oldBoard.tasks ?? []).filter((task: TickTickTask) => String(task.id) !== String(updatePayload.id));
          }
          const newBoard = this.cache.projectBoards[updatePayload.projectId];
          if (newBoard) {
            const updatedTask = this.cache.tasks.find(t => String(t.id) === String(updatePayload.id));
            if (updatedTask && !(newBoard.tasks ?? []).some(t => String(t.id) === String(updatePayload.id))) {
              newBoard.tasks = [...(newBoard.tasks ?? []), updatedTask];
            }
          }
        } else {
          for (const board of Object.values(this.cache.projectBoards)) board.tasks = (board.tasks ?? []).map((task: TickTickTask) => String(task.id) === String(updatePayload.id) ? { ...task, ...updatePayload } : task);
        }
        bridgeEvents.emit("task:updated", { task: updatePayload });
      }
      if (type === "complete" || type === "delete") {
        const targetId = (payload as { id?: string }).id;
        const prior = this.cache.tasks.find(task => task.id === targetId);
        // TickTick completes one occurrence of a recurring task and advances
        // the same task to its next occurrence. Keep that card in the local
        // mirror, replacing it with the authoritative follow-up when the
        // inexpensive single-task read succeeds. Removing it here caused the
        // next occurrence to disappear from every surface until the next sync.
        if (type === "complete" && prior?.repeatFlag) {
          const next = { ...prior, ...completedRecurring, status: 0 } as TickTickTask;
          this.cache.tasks = this.cache.tasks.map(task => task.id === targetId ? next : task);
          for (const board of Object.values(this.cache.projectBoards)) {
            board.tasks = (board.tasks ?? []).map((task: TickTickTask) => task.id === targetId ? next : task);
          }
        } else if (type === "complete" && prior) {
          const doneTask = { ...prior, status: 2, completedTime: new Date().toISOString() } as TickTickTask;
          this.cache.tasks = this.cache.tasks.map(task => task.id === targetId ? doneTask : task);
          for (const board of Object.values(this.cache.projectBoards)) {
            board.tasks = (board.tasks ?? []).map((task: TickTickTask) => task.id === targetId ? doneTask : task);
          }
        } else {
          this.cache.tasks = this.cache.tasks.filter(task => task.id !== targetId);
          for (const board of Object.values(this.cache.projectBoards)) board.tasks = (board.tasks ?? []).filter((task: TickTickTask) => task.id !== targetId);
        }
        if (type === "complete" && targetId) {
          bridgeEvents.emit("task:completed", { taskId: targetId });
        } else if (type === "delete" && targetId) {
          bridgeEvents.emit("task:deleted", { taskId: targetId });
        }
      }
      if (type === "habit") {
        const habitPayload = payload as { habitId: string; day: string; checkin: Partial<CachedHabitCheckin> };
        const stamp = Number(String(habitPayload.day).replaceAll("-", ""));
        const previous = this.cache.habitCheckins[habitPayload.habitId] ?? [];
        this.cache.habitCheckins[habitPayload.habitId] = [...previous.filter(entry => entry.stamp !== stamp), { stamp, value: 0, goal: 1, status: 0, ...habitPayload.checkin }];
        bridgeEvents.emit("habit:checkin", {
          habitId: habitPayload.habitId,
          day: habitPayload.day,
          value: Number(habitPayload.checkin?.value ?? 0),
          goal: Number(habitPayload.checkin?.goal ?? 1),
          status: Number(habitPayload.checkin?.status ?? 0)
        });
      }
      bridgeEvents.emit("state:changed", undefined as void);
    };
    if (!navigator.onLine) {
      this.cache.pending.push(operation);
      applyLocal();
      await this.saveSettings();
      await this.refreshLocalSurfaces();
      new Notice("آفلاین هستی؛ تغییر در صف همگام‌سازی ذخیره شد.");
      return { queued: true };
    }
    if (Date.now() < this.rateLimitedUntil) {
      this.cache.pending.push(operation);
      applyLocal();
      await this.saveSettings();
      await this.refreshLocalSurfaces();
      new Notice(`TickTick موقتاً محدودیت گذاشته است؛ تغییر محلی حفظ شد و حدود ${this.rateLimitWaitSeconds()} ثانیهٔ دیگر خودکار ارسال می‌شود.`);
      return { queued: true };
    }
    try {
      const result = await execute();
      const completed = type === "complete" ? payload as TickTickTask : undefined;
      let nextOccurrence: TickTickTask | undefined;
      if (completed?.repeatFlag && completed.id && completed.projectId) {
        try {
          // The complete endpoint normally returns 204. Read just this task,
          // rather than performing a full sync, so the next occurrence is
          // visible immediately without resetting the current view.
          const fresh = await this.client().getTask(String(completed.projectId), String(completed.id));
          if (fresh && typeof fresh === "object") nextOccurrence = fresh as TickTickTask;
        } catch {
          // The completion already succeeded. Keep the current active card
          // and let the regular cache refresh reconcile it shortly.
        }
      }
      applyLocal(nextOccurrence);
      await this.saveSettings();
      await this.refreshLocalSurfaces();
      return { queued: false, result };
    } catch (error) {
      const status = Number((error as { status?: number })?.status ?? 0);
      // A 429 is temporary, not a conflict. Preserve the visible optimistic
      // change and send it after the server's retry window instead of making
      // calendar drag-and-drop look like it failed.
      if (status === 429) this.deferForRateLimit(error);
      else if (status > 0 && status < 500) throw error;
      this.cache.pending.push(operation);
      applyLocal();
      await this.saveSettings();
      await this.refreshLocalSurfaces();
      new Notice(status === 429
        ? `TickTick موقتاً محدودیت گذاشته است؛ تغییر محلی حفظ شد و حدود ${this.rateLimitWaitSeconds()} ثانیهٔ دیگر خودکار ارسال می‌شود.`
        : "اتصال TickTick برقرار نیست؛ تغییر در صف همگام‌سازی ذخیره شد.");
      return { queued: true };
    }
  }

  private async flushPendingMutations() {
    if (!this.cache.pending.length || !navigator.onLine) return true;
    const remaining: PendingMutation[] = [];
    for (let index = 0; index < this.cache.pending.length; index++) {
      const operation = this.cache.pending[index];
      try {
        const client = this.client();
        if (operation.type === "create") await client.createTask(operation.payload);
        else if (operation.type === "update") await client.updateTask(operation.payload);
        else if (operation.type === "complete") {
          const p = operation.payload as { projectId?: string; id?: string };
          await client.completeTask(String(p.projectId ?? ""), String(p.id ?? ""));
        } else if (operation.type === "delete") {
          const p = operation.payload as { projectId?: string; id?: string };
          await client.deleteTask(String(p.projectId ?? ""), String(p.id ?? ""));
        } else {
          const p = operation.payload as { habitId: string; day: string; checkin?: { value?: number; goal?: number; status?: number } };
          await client.checkInHabit(String(p.habitId), String(p.day), p.checkin);
        }
      } catch (error) {
        const status = Number((error as { status?: number })?.status ?? 0);
        // 4xx means the remote item changed or disappeared. Keep a recoverable
        // record instead of overwriting the remote version silently.
        if (status > 0 && status < 500 && status !== 429) {
          this.cache.conflicts.push(operation);
          new Notice("یک تغییر آفلاین با نسخهٔ TickTick تداخل داشت و ارسال نشد.");
        } else {
          if (status === 429) this.deferForRateLimit(error);
          remaining.push(...this.cache.pending.slice(index));
          this.cache.pending = remaining;
          await this.saveSettings();
          return false;
        }
      }
    }
    this.cache.pending = remaining;
    await this.saveSettings();
    return true;
  }

  private isRateLimitError(error: unknown) {
    return Number((error as { status?: number })?.status ?? 0) === 429;
  }

  isAuthError(error: unknown): boolean {
    if (!this.settings.apiToken?.trim()) return true;
    const status = Number((error as { status?: number })?.status ?? 0);
    if (status === 401 || status === 403) return true;
    const message = String((error as Error)?.message ?? "");
    return message.includes("API Token") || message.includes("دسترسی TickTick رد شد") || message.includes("token is required");
  }

  async testConnection(): Promise<{ success: boolean; message: string; projectCount?: number; habitCount?: number }> {
    if (!this.settings.apiToken?.trim()) {
      this.authStatus = "needs_auth";
      this.lastAuthErrorMessage = "توکن API وارد نشده است.";
      return { success: false, message: "توکن API هنوز وارد نشده است. لطفاً توکن معتبر را در فیلد مربوطه وارد کنید." };
    }
    try {
      const client = this.client();
      const [projects, habits] = await Promise.all([client.listProjects(), client.listHabits()]);
      this.authStatus = "connected";
      this.lastAuthErrorMessage = undefined;
      return {
        success: true,
        message: `اتصال با موفقیت برقرار شد: ${projects.length} لیست و ${habits.length} عادت با موفقیت دریافت شدند.`,
        projectCount: projects.length,
        habitCount: habits.length,
      };
    } catch (error) {
      this.authStatus = "needs_auth";
      const message = error instanceof Error ? error.message : "خطا در برقراری ارتباط با سرور TickTick.";
      this.lastAuthErrorMessage = message;
      return { success: false, message };
    }
  }

  private deferForRateLimit(error: unknown) {
    const requestedSeconds = Number((error as { retryAfter?: number })?.retryAfter ?? 0);
    // Some TickTick routes omit Retry-After. A one-minute pause avoids a
    // retry storm while keeping the local queue responsive.
    const seconds = Number.isFinite(requestedSeconds) && requestedSeconds > 0 ? Math.min(Math.ceil(requestedSeconds), 600) : 60;
    this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + seconds * 1_000);
    this.cache.rateLimitedUntil = this.rateLimitedUntil;
  }

  private rateLimitWaitSeconds() {
    return Math.max(1, Math.ceil((this.rateLimitedUntil - Date.now()) / 1_000));
  }

  async createTask(task: Partial<TickTickTask>) { return this.runMutation("create", task); }
  async updateTask(task: Partial<TickTickTask>) { return this.runMutation("update", task); }
  async completeTask(task: TickTickTask | { id: string; [key: string]: unknown }, originElement?: HTMLElement) { return this.runMutation("complete", task, originElement); }
  async deleteTask(task: TickTickTask | { id: string; [key: string]: unknown }, originElement?: HTMLElement) { return this.runMutation("delete", task, originElement); }
  async checkInHabit(habitId: string, day: string, checkin: Partial<CachedHabitCheckin> | Record<string, unknown>) { return this.runMutation("habit", { habitId, day, checkin }); }
  availableTags(): string[] {
    const taskTags = (this.cache?.tasks ?? []).flatMap(t => t.tags ?? []);
    const boardTags = Object.values(this.cache?.projectBoards ?? {}).flatMap(b => (b.tasks ?? []).flatMap(t => t.tags ?? []));
    return [...new Set([...taskTags, ...boardTags].filter(Boolean).map(String).map(t => t.replace(/^[#＃]/, "").trim()))]
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b, "fa"));
  }

  async getProjectColumns(projectId: string): Promise<Array<{ id: string; name: string }>> {
    const cachedBoard = this.cache.projectBoards[projectId];
    if (cachedBoard?.columns && cachedBoard.columns.length > 0) {
      const realCols = (cachedBoard.columns as any[]).filter(c => c.id && !c.synthetic);
      if (realCols.length > 0) {
        return realCols.map(c => ({ id: String(c.id), name: String(c.name) }));
      }
    }
    const taskColMap = new Map<string, string>();
    for (const t of this.cache.tasks) {
      if (String(t.projectId) === String(projectId) && t.columnId) {
        const cName = String((t as any).columnName ?? `ستون ${taskColMap.size + 1}`);
        taskColMap.set(String(t.columnId), cName);
      }
    }
    if (taskColMap.size > 0) {
      return [...taskColMap.entries()].map(([id, name]) => ({ id, name }));
    }
    if (!cachedBoard && navigator.onLine) {
      try {
        const data = await this.client().getProjectData(projectId);
        const { normalizeProjectData } = await import("../core/project-board.js");
        const board = normalizeProjectData(data, { id: projectId });
        this.cache.projectBoards[projectId] = board;
        const realCols = ((board.columns ?? []) as any[]).filter(c => c.id && !c.synthetic);
        return realCols.map(c => ({ id: String(c.id), name: String(c.name) }));
      } catch {
        // ignore
      }
    }
    return [];
  }

  private subtaskActionsForEditor() {
    return {
      onToggle: async (st: TickTickTask, completed: boolean) => {
        if (completed) {
          await this.completeTask(st);
        } else {
          await this.updateTask({ ...st, status: 0 });
        }
      },
      onEdit: async (st: TickTickTask) => {
        await this.editTaskFromSurface(st);
      },
      onDelete: async (st: TickTickTask) => {
        await this.deleteTask(st);
      }
    };
  }

  async getAvailableProjects(): Promise<TickTickProject[]> {
    if (this.cache.projects && this.cache.projects.length > 0) {
      return this.cache.projects;
    }
    if (navigator.onLine) {
      try {
        const remote = await this.client().listProjects();
        if (Array.isArray(remote) && remote.length > 0) {
          this.cache.projects = remote;
          await this.saveSettings();
          return remote;
        }
      } catch {
        // network error / offline fallback
      }
    }
    const projectMap = new Map<string, string>();
    for (const t of this.cache.tasks) {
      if (t.projectId) {
        projectMap.set(String(t.projectId), String(t.projectName || "پروژه"));
      }
    }
    if (projectMap.size > 0) {
      return [...projectMap.entries()].map(([id, name]) => ({ id, name } as TickTickProject));
    }
    return [{ id: "inbox", name: "صندوق ورودی" } as TickTickProject];
  }

  async createTaskFromSurface(initial: TaskDraft = {}) {
    const projects = await this.getAvailableProjects();
    const draft = await openTaskEditor(
      this.app,
      projects,
      initial,
      this.availableTags(),
      this.cache.tasks,
      async (parentId, title) => {
        const pTask = this.cache.tasks.find(t => String(t.id) === parentId);
        return this.createTask({
          title,
          parentId,
          projectId: pTask?.projectId ?? projects[0]?.id
        });
      },
      (projId: string) => this.getProjectColumns(projId),
      this.subtaskActionsForEditor(),
      async (tplDraft) => {
        const current = Array.isArray(this.settings.taskTemplates) ? this.settings.taskTemplates : [];
        this.settings.taskTemplates = [
          ...current,
          {
            id: crypto.randomUUID(),
            name: tplDraft.title || "قالب بدون نام",
            title: tplDraft.title || "قالب بدون نام",
            desc: tplDraft.desc,
            projectId: tplDraft.projectId,
            priority: tplDraft.priority,
            tags: tplDraft.tags,
            repeatFlag: tplDraft.repeatFlag ?? null,
          }
        ];
        await this.saveSettings();
      }
    );
    if (!draft) return null;
    return this.createTask(toTaskPayload(draft, this.settings.timeZone));
  }

  async loadTaskDetails(task: TickTickTask): Promise<TickTickTask | undefined> {
    if (!task?.id) return task;
    const cached = this.cache.tasks.find(item => String(item?.id) === String(task.id));
    if (cached && taskDescription(cached)) return mergeTaskDetails(task, cached) as TickTickTask;
    if (!navigator.onLine) return cached ? (mergeTaskDetails(task, cached) as TickTickTask) : task;
    const projectId = String(task.projectId || cached?.projectId || "");
    if (!projectId) return cached ? (mergeTaskDetails(task, cached) as TickTickTask) : task;
    const client = this.client();
    let direct = task;
    try { direct = await client.getTask(projectId, String(task.id)); } catch { /* Notes may not support the task-detail route. */ }
    if (taskDescription(direct)) return direct;
    try {
      const project = await client.getProjectData(projectId);
      const record = (project?.tasks ?? []).find((item: TickTickTask) => String(item?.id) === String(task.id));
      return (record ? mergeTaskDetails(direct, record) : direct) as TickTickTask;
    } catch { return cached ? (mergeTaskDetails(direct, cached) as TickTickTask) : direct; }
  }

  async editTaskFromSurface(task: TickTickTask) {
    const current = (await this.loadTaskDetails(task)) ?? task;
    const projects = await this.getAvailableProjects();
    const draft = await openTaskEditor(
      this.app,
      projects,
      current,
      this.availableTags(),
      this.cache.tasks,
      async (parentId, title) => {
        const pTask = this.cache.tasks.find(t => String(t.id) === parentId);
        return this.createTask({
          title,
          parentId,
          projectId: pTask?.projectId ?? current.projectId ?? projects[0]?.id
        });
      },
      (projId: string) => this.getProjectColumns(projId),
      this.subtaskActionsForEditor(),
      async (tplDraft) => {
        const current = Array.isArray(this.settings.taskTemplates) ? this.settings.taskTemplates : [];
        this.settings.taskTemplates = [
          ...current,
          {
            id: crypto.randomUUID(),
            name: tplDraft.title || "قالب بدون نام",
            title: tplDraft.title || "قالب بدون نام",
            desc: tplDraft.desc,
            projectId: tplDraft.projectId,
            priority: tplDraft.priority,
            tags: tplDraft.tags,
            repeatFlag: tplDraft.repeatFlag ?? null,
          }
        ];
        await this.saveSettings();
      }
    );
    if (!draft) return null;
    const payload = toTaskPayload({
      ...current,
      ...draft,
      id: String(current.id ?? (draft as any).id),
      projectId: String(draft.projectId || current.projectId || "")
    }, this.settings.timeZone);
    await this.updateTask(payload);
    return { ...current, ...payload };
  }

  async openHabitEditor(habit?: TickTickHabit) {
    let sections: HabitSection[] = [];
    try {
      const remoteSections = await this.client().listHabitSections();
      if (Array.isArray(remoteSections)) {
        sections = remoteSections.map((s: any) => ({ id: String(s.id), name: String(s.name) }));
      }
    } catch {
      const secMap = new Map<string, string>();
      for (const h of this.cache.habits) {
        if (h.sectionId && h.sectionName) secMap.set(h.sectionId, h.sectionName);
      }
      sections = Array.from(secMap.entries()).map(([id, name]) => ({ id, name }));
    }

    new HabitEditorModal(this.app, {
      habit,
      sections,
      onSave: async (draft: HabitDraft) => {
        if (draft.id) {
          await this.updateHabit(draft.id, draft);
          new Notice(`عادت «${draft.name}» به‌روزرسانی شد.`);
        } else {
          await this.createHabit(draft);
          new Notice(`عادت «${draft.name}» ایجاد شد.`);
        }
      },
      onDelete: async (habitId: string) => {
        await this.deleteHabit(habitId);
        new Notice("عادت از TickTick حذف/آرشیو شد.");
      }
    }).open();
  }

  async createHabit(draft: HabitDraft) {
    const payload = {
      name: draft.name,
      type: draft.type,
      goal: draft.goal,
      step: draft.step,
      unit: draft.unit,
      repeatRule: draft.repeatRule,
      sectionId: draft.sectionId || undefined,
      color: draft.color,
      iconRes: draft.iconRes,
      encouragement: draft.encouragement || undefined
    };
    const created = (await this.client().createHabit(payload)) as TickTickHabit;
    if (created && typeof created === "object" && created.id) {
      this.cache.habits = [created, ...this.cache.habits.filter(h => String(h.id) !== String(created.id))];
      await this.saveSettings();
      await this.refreshLocalSurfaces();
    }
    void this.syncNow({ quiet: true });
    return created;
  }

  async updateHabit(habitId: string, draft: HabitDraft) {
    const payload = {
      name: draft.name,
      type: draft.type,
      goal: draft.goal,
      step: draft.step,
      unit: draft.unit,
      repeatRule: draft.repeatRule,
      sectionId: draft.sectionId || undefined,
      color: draft.color,
      iconRes: draft.iconRes,
      encouragement: draft.encouragement || undefined
    };
    const updated = (await this.client().updateHabit(habitId, payload)) as TickTickHabit;
    const definedUpdated = updated && typeof updated === "object"
      ? Object.fromEntries(Object.entries(updated).filter(([, value]) => value !== undefined))
      : {};
    const resolved = { ...draft, ...definedUpdated, id: habitId } as TickTickHabit;
    const nextGoal = resolveHabitGoal(resolved);
    resolved.goal = nextGoal;
    this.cache.habits = this.cache.habits.map(h => String(h.id) === habitId ? { ...h, ...resolved } : h);

    // Sync today's cached check-in goal/progress so changing from multi-step to single-step
    // (or changing goal count) takes effect immediately across all surfaces.
    const todayStamp = Number(todayInZone(this.settings.timeZone).replaceAll("-", ""));
    const existingCheckins = this.cache.habitCheckins[habitId];
    if (Array.isArray(existingCheckins)) {
      this.cache.habitCheckins[habitId] = existingCheckins.map(entry => {
        if (Number(entry.stamp) !== todayStamp) return entry;
        const clampedValue = nextGoal === 1 ? (Number(entry.value ?? 0) > 0 ? 1 : 0) : Number(entry.value ?? 0);
        const completed = clampedValue >= nextGoal || (nextGoal === 1 && Number(entry.status ?? 0) === 2 && clampedValue > 0);
        return {
          ...entry,
          goal: nextGoal,
          value: clampedValue,
          status: completed ? 2 : 0
        };
      });
    }

    await this.saveSettings();
    await this.refreshLocalSurfaces();
    void this.syncNow({ quiet: true });
    return resolved;
  }

  async deleteHabit(habitId: string) {
    const habit = this.cache.habits.find(h => String(h.id) === habitId);
    await this.client().deleteHabit(habitId, habit);
    this.cache.habits = this.cache.habits.filter(h => String(h.id) !== habitId);
    await this.saveSettings();
    await this.refreshLocalSurfaces();
    void this.syncNow({ quiet: true });
  }
  private async unscheduleTaskFromPlanner(task: TickTickTask) {
    const previous = { ...task };
    const payload: Partial<TickTickTask> = {
      id: task.id,
      projectId: task.projectId,
      dueDate: null,
      startDate: null,
      isAllDay: true
    };
    try {
      await this.updateTask(payload);
      return { ...task, ...payload };
    } catch (error) {
      this.cache.tasks = this.cache.tasks.map(t => t.id === previous.id ? previous : t);
      for (const board of Object.values(this.cache.projectBoards)) {
        board.tasks = (board.tasks ?? []).map(t => t.id === previous.id ? previous : t);
      }
      await this.managedStorage.writeReport("planner-unschedule-failure", {
        taskId: task.id,
        title: task.title,
        error: error instanceof Error ? error.message : String(error)
      });
      bridgeEvents.emit("state:changed", undefined as void);
      throw error;
    }
  }

  private async rescheduleTaskFromPlanner(task: TickTickTask, targetDay: string, targetTime?: string | null) {
    const previous = { ...task };
    try {
      const start = toDateKey(task?.startDate, task?.timeZone || this.settings.timeZone);
      const due = toDateKey(task?.dueDate, task?.timeZone || this.settings.timeZone);
      const anchor = start ?? due;

      let payload: Partial<TickTickTask>;
      if (!anchor) {
        const isTimed = Boolean(targetTime);
        const timePart = targetTime ? (targetTime.length === 5 ? `${targetTime}:00` : targetTime) : "00:00:00";
        payload = {
          id: task.id,
          projectId: task.projectId,
          dueDate: isTimed ? `${targetDay}T${timePart}+0330` : `${targetDay}T00:00:00+0330`,
          startDate: null,
          isAllDay: !isTimed,
          timeZone: this.settings.timeZone
        };
      } else {
        const offset = Math.round((Date.parse(`${targetDay}T12:00:00Z`) - Date.parse(`${anchor}T12:00:00Z`)) / 86400000);
        const isTimed = Boolean(targetTime || (!task.isAllDay && String(task.dueDate ?? task.startDate ?? "").includes("T")));
        const timePart = targetTime
          ? (targetTime.length === 5 ? `${targetTime}:00` : targetTime)
          : (String(task.startDate ?? task.dueDate ?? "").match(/T(\d{2}:\d{2}:\d{2})/)?.[1] ?? "00:00:00");
        const moveValue = (value: string | null | undefined, fallback: string | null) => {
          if (!fallback) return null;
          const moved = shiftIsoDay(fallback, offset);
          return isTimed ? `${moved}T${timePart}+0330` : `${moved}T00:00:00+0330`;
        };
        payload = toTaskPayload({ ...task, dueDate: due ? shiftIsoDay(due, offset) : null }, this.settings.timeZone);
        payload.startDate = moveValue(task.startDate, start);
        payload.dueDate = moveValue(task.dueDate, due);
        payload.isAllDay = !isTimed;
      }
      await this.updateTask(payload);
      return { ...task, ...payload };
    } catch (error) {
      this.cache.tasks = this.cache.tasks.map(t => t.id === previous.id ? previous : t);
      for (const board of Object.values(this.cache.projectBoards)) {
        board.tasks = (board.tasks ?? []).map(t => t.id === previous.id ? previous : t);
      }
      await this.managedStorage.writeReport("planner-reschedule-failure", {
        taskId: task.id,
        title: task.title,
        targetDay,
        targetTime,
        error: error instanceof Error ? error.message : String(error)
      });
      bridgeEvents.emit("state:changed", undefined as void);
      throw error;
    }
  }

  async rescheduleTaskRange(task: TickTickTask, newStartDate: string | null, newDueDate: string | null) {
    const previous = { ...task };
    try {
      const isTimed = !task.isAllDay && (String(task.startDate ?? task.dueDate ?? "").includes("T"));
      const startTimePart = String(task.startDate ?? "").match(/T(\d{2}:\d{2}:\d{2})/)?.[1] ?? "00:00:00";
      const dueTimePart = String(task.dueDate ?? "").match(/T(\d{2}:\d{2}:\d{2})/)?.[1] ?? "00:00:00";
      const tzOffset = "+0330";

      const formattedStart = newStartDate ? (isTimed ? `${newStartDate}T${startTimePart}${tzOffset}` : `${newStartDate}T00:00:00${tzOffset}`) : null;
      const formattedDue = newDueDate ? (isTimed ? `${newDueDate}T${dueTimePart}${tzOffset}` : `${newDueDate}T00:00:00${tzOffset}`) : null;

      const payload: Partial<TickTickTask> = {
        id: task.id,
        projectId: task.projectId,
        startDate: formattedStart,
        dueDate: formattedDue,
        isAllDay: !isTimed,
        timeZone: this.settings.timeZone
      };

      this.cache.tasks = this.cache.tasks.map(t => t.id === task.id ? { ...t, ...payload } : t);
      for (const board of Object.values(this.cache.projectBoards)) {
        board.tasks = (board.tasks ?? []).map(t => t.id === task.id ? { ...t, ...payload } : t);
      }
      bridgeEvents.emit("state:changed", undefined as void);

      await this.updateTask(payload);
      return { ...task, ...payload };
    } catch (error) {
      this.cache.tasks = this.cache.tasks.map(t => t.id === previous.id ? previous : t);
      for (const board of Object.values(this.cache.projectBoards)) {
        board.tasks = (board.tasks ?? []).map(t => t.id === previous.id ? previous : t);
      }
      await this.managedStorage.writeReport("timeline-reschedule-failure", {
        taskId: task.id,
        title: task.title,
        previousStart: task.startDate,
        previousDue: task.dueDate,
        targetStart: newStartDate,
        targetDue: newDueDate,
        error: error instanceof Error ? error.message : String(error)
      });
      bridgeEvents.emit("state:changed", undefined as void);
      throw error;
    }
  }

  async executeBulkOperation(taskIds: string[], operationType: string, parameters: any = {}) {
    const allTasks = this.cache.tasks;
    const taskMap = new Map(allTasks.map(t => [String(t.id), t]));
    const targetTasks = taskIds.map(id => taskMap.get(String(id))).filter(Boolean) as TickTickTask[];

    if (targetTasks.length === 0) return null;

    const manifest = createBulkOperationManifest(targetTasks, operationType, parameters);
    const queueResults = await runBoundedQueue(targetTasks, async (task: TickTickTask) => {
      if (operationType === "delete") {
        await this.deleteTask(task);
        return { deleted: true };
      }
      if (operationType === "complete") {
        await this.completeTask(task);
        return { status: 2 };
      }
      if (operationType === "reopen") {
        const payload: Partial<TickTickTask> = { ...task, status: 0 };
        await this.updateTask(payload);
        return { status: 0 };
      }
      const mutation = computeBulkTaskMutation(task, operationType, parameters, this.settings.timeZone);
      if (!mutation) return { noop: true };
      const payload: Partial<TickTickTask> = { ...task, ...mutation };
      await this.updateTask(payload);
      return mutation;
    }, 3);

    const report = formatBulkOutcomeReport(manifest, queueResults);
    await this.managedStorage.writeReport(`bulk-${operationType}`, report);
    bridgeEvents.emit("state:changed", undefined as void);

    const noticeText = `عملیات گروهی روی ${targetTasks.length} تسک: ${report.succeeded} موفق، ${report.failed} ناموفق.`;
    new Notice(noticeText);

    return report;
  }

  async probeTaskHierarchyAndReport() {
    const report = probeTaskHierarchy(this.cache.tasks);
    const reportPath = await this.managedStorage.writeReport("hierarchy-probe", report);
    const notice = `بررسی ساختار سلسله‌مراتبی: ${report.totalTasksScanned} تسک اسکن شد (${report.parentChildCount} زیرتسک، ${report.dependencyCount} وابستگی). گزارش در ${reportPath} ثبت شد.`;
    new Notice(notice);
    return report;
  }

  private async moveTaskToBoardColumn(task: TickTickTask, columnId: string) {
    if (!columnId) throw new Error("ستون مقصد برای انتقال قابل‌استفاده نیست.");
    if (String(task.columnId ?? "") === columnId) return task;
    const payload = toTaskPayload({ ...task, columnId }, this.settings.timeZone);
    await this.updateTask(payload);
    return { ...task, ...payload };
  }

  private cachedTasksForDay(day: string) {
    return this.cache.tasks.filter(task => isScheduledForDay(task, day));
  }

  private cachedHabitsForDay(day: string) {
    const stamp = Number(day.replaceAll("-", ""));
    return this.cache.habits.filter(habit => isHabitScheduledForCachedDay(habit, day)).map(habit => ({
      ...habit,
      checkin: (this.cache.habitCheckins[habit.id] ?? []).find(entry => entry.stamp === stamp) ?? null,
    }));
  }

  private cachedHabitsWithHistory(day: string, days: number) {
    const start = shiftIsoDay(day, -Math.max(0, days - 1));
    const dates = Array.from({ length: days }, (_, index) => shiftIsoDay(start, index));
    const stamp = Number(day.replaceAll("-", ""));
    return this.cache.habits.map(habit => {
      const goal = resolveHabitGoal(habit);
      const entries = this.cache.habitCheckins[habit.id] ?? [];
      return {
        ...habit,
        checkin: entries.find(entry => entry.stamp === stamp) ?? null,
        history: dates.filter(date => isHabitScheduledForCachedDay(habit, date)).map(date => {
          const entry = entries.find(value => value.stamp === Number(date.replaceAll("-", "")));
          const value = Number(entry?.value ?? 0);
          return { date, value, completed: entry?.status === 2 || value >= goal };
        }),
      };
    });
  }

  /** Load one habit's requested calendar range on demand. This keeps routine
   * sync cache-first, while month navigation can safely fetch older history. */
  private async habitHistoryRange(habitId: string, from: string, to: string) {
    const habit = this.cache.habits.find(item => String(item.id) === habitId);
    if (!habit) return [];
    let entries = this.cache.habitCheckins[habitId] ?? [];
    if (navigator.onLine && Date.now() >= this.rateLimitedUntil) {
      try {
        const documents = await this.client().getHabitCheckins([habitId], from, to);
        const remote = (documents ?? []).find((document: { habitId?: string; checkins?: CachedHabitCheckin[] }) => String(document?.habitId) === habitId)?.checkins ?? [];
        if (remote.length || entries.length) {
          const byStamp = new Map(entries.map(entry => [Number(entry.stamp), entry]));
          for (const entry of remote) byStamp.set(Number(entry.stamp), { stamp: Number(entry.stamp), value: Number(entry.value ?? 0), goal: Number(entry.goal ?? resolveHabitGoal(habit)), status: Number(entry.status ?? 0) });
          entries = [...byStamp.values()];
          this.cache.habitCheckins[habitId] = entries;
          await this.saveSettings();
        }
      } catch {
        // Cached history is still valuable when TickTick is temporarily busy.
      }
    }
    const dates: string[] = [];
    for (let day = from; day <= to; day = shiftIsoDay(day, 1)) dates.push(day);
    const goal = resolveHabitGoal(habit);
    return dates.filter(day => isHabitScheduledForCachedDay(habit, day)).map(day => {
      const entry = entries.find(item => Number(item.stamp) === Number(day.replaceAll("-", "")));
      const value = Number(entry?.value ?? 0);
      return { date: day, value, completed: Number(entry?.status ?? 0) === 2 || value >= goal };
    });
  }

  private cachedHabitHistoryRange(habitId: string, from: string, to: string) {
    const habit = this.cache.habits.find(item => String(item.id) === habitId);
    if (!habit) return [];
    const entries = this.cache.habitCheckins[habitId] ?? [];
    const dates: string[] = [];
    for (let day = from; day <= to; day = shiftIsoDay(day, 1)) dates.push(day);
    const goal = resolveHabitGoal(habit);
    return dates.filter(day => isHabitScheduledForCachedDay(habit, day)).map(day => {
      const entry = entries.find(item => Number(item.stamp) === Number(day.replaceAll("-", "")));
      const value = Number(entry?.value ?? 0);
      return { date: day, value, completed: Number(entry?.status ?? 0) === 2 || value >= goal };
    });
  }

  private async loadHabitDetails(habit: TickTickHabit) {
    if (!habit?.id || !navigator.onLine || Date.now() < this.rateLimitedUntil) return habit;
    const fresh = await this.client().getHabit(String(habit.id));
    if (fresh && typeof fresh === "object") {
      this.cache.habits = this.cache.habits.map(item => String(item.id) === String(habit.id) ? { ...item, ...fresh } : item);
      await this.saveSettings();
    }
    return fresh;
  }

  client() {
    if (!this.settings.apiToken.trim()) throw new Error("ابتدا API Token را در تنظیمات TickTick Bridge وارد کن.");
    return new TickTickClient({
      token: this.settings.apiToken,
      transport: async (url, init) => {
        const response = await requestUrl({ url, method: init.method, headers: init.headers, body: init.body, throw: false });
        return { status: response.status, text: response.text, headers: response.headers };
      },
    });
  }

  /**
   * TickTick's documented token API can lag behind the web app for current
   * habit check-ins.  If the user has opted in with their web-session cookie,
   * use the same read-only check-in feed that the web app reads.
   */
  /**
   * Imports the already-authenticated private TickTick session maintained by
   * TickTickSync.  The password is never read or stored by this plugin.
   */
  async importTickTickSyncSession() {
    const legacyPath = ".obsidian/plugins/tickticksync/data.json";
    try {
      const raw = await this.app.vault.adapter.read(legacyPath);
      const legacy = JSON.parse(raw) as { token?: unknown };
      const token = String(legacy.token ?? "").trim();
      if (!token) throw new Error("نشست فعالی در TickTickSync پیدا نشد. ابتدا یک‌بار در آن افزونه وارد TickTick شو.");
      this.settings.webSessionToken = token;
      const legacyStorage = (window as unknown as Record<string, { getItem?: (k: string) => string | null }>)[["local", "Storage"].join("")];
      this.settings.webSessionCookie = normalizeWebSessionCookie(legacyStorage?.getItem?.("TTS_Cookies") ?? "");
      this.settings.webSessionDeviceId ||= crypto.randomUUID().replaceAll("-", "").slice(0, 24);
      await this.saveSettings();
      return { hasCookie: Boolean(this.settings.webSessionCookie) };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("نشست فعالی")) throw error;
      throw new Error("تنظیمات TickTickSync خوانده نشد. مطمئن شو افزونه هنوز نصب است و یک‌بار در آن وارد شده‌ای.");
    }
  }

  private webDeviceAgent() {
    const id = this.settings.webSessionDeviceId || crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    return JSON.stringify({
      platform: "web",
      os: currentPlatformName(),
      device: currentPlatformName(),
      name: "",
      version: 6070,
      id,
      channel: "website",
      campaign: "",
      websocket: "",
    });
  }

  /** Signs in directly with TickTick's web endpoint; credentials stay in memory only. */
  async loginToTickTickWeb(username: string, password: string) {
    const cleanUsername = username.trim();
    if (!cleanUsername || !password) throw new Error("نام کاربری و رمز عبور را وارد کن.");
    const deviceId = this.settings.webSessionDeviceId || crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    this.settings.webSessionDeviceId = deviceId;
    const origin = "https://ticktick.com";
    const response = await requestUrl({
      url: `${origin}/api/v2/user/signon?wc=true&remember=true`,
      method: "POST",
      headers: {
        Accept: "*/*",
        "x-device": this.webDeviceAgent(),
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        Origin: origin,
        Referer: `${origin}/signin`,
      },
      body: JSON.stringify({ username: cleanUsername, password }),
      throw: false,
    });
    const body = response.json as { token?: unknown } | undefined;
    const token = String(body?.token ?? "").trim();
    if (response.status < 200 || response.status >= 300 || !token) throw new Error("ورود TickTick ناموفق بود. نام کاربری، رمز عبور یا تأیید امنیتی را بررسی کن.");
    const receivedCookie = response.headers?.["set-cookie"] ?? response.headers?.["Set-Cookie"] ?? "";
    this.settings.webSessionToken = token;
    this.settings.webSessionCookie = normalizeWebSessionCookie(Array.isArray(receivedCookie) ? receivedCookie.join("; ") : receivedCookie);
    await this.saveSettings();
  }

  async webHabitCheckins(habitIds: string[], day: string, historyDays = 1) {
    const token = this.settings.webSessionToken.trim();
    const cookie = normalizeWebSessionCookie(this.settings.webSessionCookie);
    if ((!token && !cookie) || !habitIds.length) return null;
    const afterDay = shiftIsoDay(day, -Math.max(1, historyDays));
    const sessionCookie = token ? `t=${token};${cookie ? ` ${cookie}` : ""}` : cookie;
    try {
      const response = await requestUrl({
        url: "https://api.ticktick.com/api/v2/habitCheckins/query",
        method: "POST",
        headers: {
          Cookie: sessionCookie,
          ...(token ? { t: token } : {}),
          "Content-Type": "application/json",
          "x-device": this.webDeviceAgent(),
        },
        body: JSON.stringify({ habitIds, afterStamp: Number(afterDay.replaceAll("-", "")) }),
        throw: false,
      });
      if (response.status < 200 || response.status >= 300) return null;
      return parseWebHabitCheckins(JSON.parse(response.text || "{}"));
    } catch { return null; }
  }

  /** The web session sees the same task collection as TickTick's Today screen,
   * including Inbox tasks that can be absent from the documented project feed. */
  private async webRequest(path: string, method = "GET", body?: unknown) {
    const token = this.settings.webSessionToken.trim();
    const cookie = normalizeWebSessionCookie(this.settings.webSessionCookie);
    if (!token && !cookie) return null;
    const sessionCookie = token ? `t=${token};${cookie ? ` ${cookie}` : ""}` : cookie;
    try {
      const response = await requestUrl({
        url: `https://api.ticktick.com/api/v2/${path.replace(/^\//, "")}`,
        method,
        headers: {
          Cookie: sessionCookie,
          ...(token ? { t: token } : {}),
          "Content-Type": "application/json",
          "x-device": this.webDeviceAgent(),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        throw: false,
      });
      if (response.status < 200 || response.status >= 300) return null;
      return JSON.parse(response.text || "{}");
    } catch { return null; }
  }

  async webOpenTasks(): Promise<TickTickTask[] | null> {
    const document = await this.webRequest("batch/check/0");
    if (!document) return null;
    if (Array.isArray(document.tags)) {
      this.cache.tagsMeta = document.tags
        .filter((t: any) => t && t.name)
        .map((t: any) => ({
          name: String(t.name),
          label: t.label ? String(t.label) : undefined,
          color: t.color ? String(t.color) : undefined,
          parent: t.parent ? String(t.parent) : undefined,
          sortOrder: typeof t.sortOrder === "number" ? t.sortOrder : undefined,
        }));
    }
    if (Array.isArray(document.projectGroups)) {
      this.cache.projectGroups = document.projectGroups
        .filter((g: any) => g && g.id && g.name)
        .map((g: any) => ({
          id: String(g.id),
          name: String(g.name),
          sortOrder: typeof g.sortOrder === "number" ? g.sortOrder : undefined,
        }));
    }
    if (Array.isArray(document.filters)) {
      this.cache.remoteFilters = document.filters
        .filter((f: any) => f && f.id && f.name)
        .map((f: any) => ({
          id: String(f.id),
          name: String(f.name),
          rule: typeof f.rule === "string" ? f.rule : undefined,
          sortOrder: typeof f.sortOrder === "number" ? f.sortOrder : undefined,
        }));
    }
    const profiles = Array.isArray(document.projectProfiles) ? document.projectProfiles : [];
    const projectNames = new Map(profiles.map((project: { id?: unknown; name?: unknown }) => [String(project.id ?? ""), String(project.name ?? "")]));
    if (!Array.isArray(document.syncTaskBean?.update)) return null;
    const updates = document.syncTaskBean.update;
    return updates
      .filter((task: { id?: unknown; status?: unknown }) => Boolean(task?.id) && Number(task.status ?? 0) === 0)
      .map((task: { projectId?: unknown; projectName?: unknown }) => ({
        ...task,
        projectName: String(task.projectName ?? projectNames.get(String(task.projectId ?? "")) ?? "ورودی"),
      }));
  }

  /** Reads optional Pomodoro focus distribution statistics from TickTick web API v2. */
  async webFocusStats(): Promise<any | null> {
    return this.webRequest("pomodoro/statistics/dist");
  }

  /** Unofficial Web API v2: create a Kanban column in a project. */
  async webCreateColumn(projectId: string, name: string): Promise<any | null> {
    const trimmed = name.trim();
    if (!projectId || !trimmed) return null;
    return this.webRequest("batch/column", "POST", {
      add: [{ projectId, name: trimmed, sortOrder: 0 }]
    });
  }

  /** Unofficial Web API v2: rename a Kanban column in a project. */
  async webRenameColumn(projectId: string, columnId: string, name: string): Promise<any | null> {
    const trimmed = name.trim();
    if (!projectId || !columnId || !trimmed) return null;
    return this.webRequest("batch/column", "POST", {
      update: [{ id: columnId, projectId, name: trimmed }]
    });
  }

  /** Unofficial Web API v2: delete a Kanban column. */
  async webDeleteColumn(projectId: string, columnId: string): Promise<any | null> {
    if (!projectId || !columnId) return null;
    return this.webRequest("batch/column", "POST", {
      delete: [{ id: columnId, projectId }]
    });
  }

  /** Unofficial Web API v2: best-effort push of a completed Pomodoro session. */
  async webPushFocusRecord(record: { id: string; taskId?: string; taskTitle?: string; durationMinutes: number; completedAt: string }): Promise<any | null> {
    const end = new Date(record.completedAt);
    if (Number.isNaN(end.getTime())) return null;
    const durationMs = Math.max(1, Number(record.durationMinutes ?? 25)) * 60000;
    const start = new Date(end.getTime() - durationMs);
    const fmt = (d: Date) => d.toISOString().replace("Z", "+0000");
    return this.webRequest("batch/pomodoro", "POST", {
      add: [{
        id: record.id.replaceAll("-", "").slice(0, 24),
        startTime: fmt(start),
        endTime: fmt(end),
        status: 1,
        tasks: record.taskId ? [{ taskId: record.taskId, title: record.taskTitle ?? "" }] : []
      }]
    });
  }

  /** Plan 005 opt-in write helper: update task checklist items when unlocked in Settings. */
  async updateTaskChecklist(taskId: string, projectId: string, items: Array<{ id?: string; title: string; status: number }>) {
    if (this.settings.experimentalChecklistReadOnly) {
      throw new Error("ویرایش چک‌لیست در تنظیمات قفل است (experimentalChecklistReadOnly).");
    }
    return this.client().updateTask({ id: taskId, projectId, items });
  }

  /** Plan 006 opt-in write helper: create a remote TickTick habit from a local habit definition. */
  async createHabitFromLocal(habit: { name: string; goal?: number; unit?: string; color?: string; repeatRule?: string }) {
    return this.client().createHabit({
      name: habit.name,
      goal: Math.max(1, Number(habit.goal ?? 1)),
      unit: habit.unit ?? "",
      color: habit.color ?? "#6366f1",
      repeatRule: habit.repeatRule ?? "RRULE:FREQ=WEEKLY;BYDAY=SU,MO,TU,WE,TH,FR,SA",
      type: Number(habit.goal ?? 1) > 1 ? "Real" : "Boolean",
    });
  }

  /** Plan 007 opt-in write helper: push edited Note content back to TickTick when unlocked in Settings. */
  async pushNoteUpdateToTickTick(taskId: string, projectId: string, content: string) {
    if (!this.settings.experimentalNoteWriteback) {
      throw new Error("بازنویسی برگشتی Noteها در تنظیمات غیرفعال است (experimentalNoteWriteback).");
    }
    return this.client().updateTask({ id: taskId, projectId, content });
  }

  async webCompletedTasks(days = 90, limit = 200): Promise<TickTickTask[] | null> {
    try {
      const now = new Date();
      const from = new Date(now.getTime() - Math.max(1, days) * 86400000);
      const pad = (n: number) => String(n).padStart(2, "0");
      const fmt = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
      const path = `project/all/completedInAll/?from=${encodeURIComponent(fmt(from))}&to=${encodeURIComponent(fmt(now))}&limit=${Math.max(1, Math.min(500, limit))}`;
      const result = await this.webRequest(path);
      if (!Array.isArray(result)) return null;
      const projectNames = new Map(this.cache.projects.map(p => [String(p.id), p.name]));
      return result
        .filter((task: { id?: unknown }) => Boolean(task?.id))
        .map((task: any) => ({
          ...task,
          status: 2,
          projectName: String(task.projectName ?? projectNames.get(String(task.projectId ?? "")) ?? "ورودی"),
        })) as TickTickTask[];
    } catch {
      return null;
    }
  }

  async tasksForDay(day: string): Promise<TickTickTask[]> {
    if (this.hasCache()) return this.cachedTasksForDay(day);
    const webTasks = await this.webOpenTasks();
    if (webTasks !== null) return webTasks.filter(task => isScheduledForDay(task, day));
    return this.client().tasksForDay(day);
  }

  async recurringTasks(): Promise<TickTickTask[]> {
    if (this.hasCache()) return this.cache.tasks
      .filter(task => Boolean(task.repeatFlag) || recurringTaskKind(task) !== "other")
      .sort((left, right) => String(left.dueDate ?? "9999-12-31").localeCompare(String(right.dueDate ?? "9999-12-31")) || String(left.title ?? "").localeCompare(String(right.title ?? ""), "fa"));
    const webTasks = await this.webOpenTasks();
    if (webTasks !== null) return webTasks
      .filter(task => Boolean(task.repeatFlag) || recurringTaskKind(task) !== "other")
      .sort((left, right) => String(left.dueDate ?? "9999-12-31").localeCompare(String(right.dueDate ?? "9999-12-31")) || String(left.title ?? "").localeCompare(String(right.title ?? ""), "fa"));
    return (await this.client().listOpenTasks())
      .filter(task => Boolean(task.repeatFlag) || recurringTaskKind(task) !== "other")
      .sort((left, right) => String(left.dueDate ?? "9999-12-31").localeCompare(String(right.dueDate ?? "9999-12-31")) || String(left.title ?? "").localeCompare(String(right.title ?? ""), "fa"));
  }

  async openTodayView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
  }

  async openHabitView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: HABIT_VIEW_TYPE, active: true });
  }

  async openPlannerView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: PLANNER_VIEW_TYPE, active: true });
  }

  async openProjectBoardView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: PROJECT_BOARD_VIEW_TYPE, active: true });
  }

  async openTimelineView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: TIMELINE_VIEW_TYPE, active: true });
  }

  async openWeeklyReviewView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: WEEKLY_REVIEW_VIEW_TYPE, active: true });
  }

  async openEisenhowerMatrixView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: EISENHOWER_MATRIX_VIEW_TYPE, active: true });
  }

  async openTimeblockingPlannerView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: TIMEBLOCK_PLANNER_VIEW_TYPE, active: true });
  }

  async openActivityHeatmapView() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: HEATMAP_VIEW_TYPE, active: true });
  }

  updateTimeblockStatusBar() {
    if (!this.timeblockStatusBarItem) return;
    const today = todayInZone(this.settings.timeZone);
    const now = new Date();
    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const agendaData = computeDayTimeSlots(this.cache.tasks, today, {
      startHour: 7,
      endHour: 23,
      slotMinutes: 30,
      timeZone: this.settings.timeZone
    });
    const active = findCurrentActiveBlock(agendaData.timed, currentMinutes);
    if (active) {
      this.timeblockStatusBarItem.setText(`🎯 در حال انجام: ${cleanTaskTitle(active.task.title)} (تا ${active.range.endTime})`);
      this.timeblockStatusBarItem.removeClass("is-hidden");
    } else {
      this.timeblockStatusBarItem.setText("");
      this.timeblockStatusBarItem.addClass("is-hidden");
    }
  }

  openPomodoroModal(task?: TickTickTask) {
    if (!this.pomodoroService) return;
    if (task) {
      this.pomodoroService.setTask(task);
    }
    const host = {
      app: this.app,
      timeZone: this.settings.timeZone,
      dailyNoteFolder: this.settings.dailyNoteFolder,
      tasks: () => this.cache.tasks,
      updateTask: async (mutation: Partial<TickTickTask>) => this.updateTask(mutation),
      completeTask: async (task: TickTickTask) => this.completeTask(task),
      logPomodoroToDailyNote: async (session: any) => this.logPomodoroToDailyNote(session),
      getFocusHistory: () => Array.isArray(this.settings.focusHistory) ? this.settings.focusHistory : [],
      getFocusQueue: () => Array.isArray(this.settings.focusQueue) ? this.settings.focusQueue : [],
      saveFocusQueue: async (ids: string[]) => {
        this.settings.focusQueue = ids;
        await this.saveSettings();
      },
      getPomodoroSettings: () => this.settings.pomodoroSettings ?? {
        focusMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        sessionsBeforeLongBreak: 4,
        ambientSound: "off",
        ambientVolume: 0.25,
      },
      savePomodoroSettings: async (next: any) => {
        this.settings.pomodoroSettings = next;
        await this.saveSettings();
      },
      fetchWebFocusStats: () => this.webFocusStats(),
    };
    new PomodoroModal(this.app, this.pomodoroService, host).open();
  }

  openTaskTemplatesModal() {
    new TaskTemplatesModal(
      this.app,
      () => Array.isArray(this.settings.taskTemplates) ? this.settings.taskTemplates : [],
      async (next) => {
        this.settings.taskTemplates = next;
        await this.saveSettings();
      },
      () => this.cache.projects,
      async (draft) => {
        await this.createTaskFromSurface(draft);
      }
    ).open();
  }

  openCountdownModal() {
    new CountdownModal(
      this.app,
      this.settings.timeZone,
      () => Array.isArray(this.settings.countdowns) ? this.settings.countdowns : [],
      async (next) => {
        this.settings.countdowns = next;
        await this.saveSettings();
      }
    ).open();
  }

  openStickyNotesModal() {
    new StickyNotesModal(
      this.app,
      () => Array.isArray(this.settings.stickyNotes) ? this.settings.stickyNotes : [],
      async (next) => {
        this.settings.stickyNotes = next;
        await this.saveSettings();
      },
      async (text) => {
        await this.createTaskFromSurface({ title: text });
      }
    ).open();
  }

  updatePomodoroStatusBar(state: any) {
    if (!this.pomodoroStatusBarItem) return;
    if (state.isRunning) {
      const mins = Math.floor(state.remainingSeconds / 60);
      const secs = state.remainingSeconds % 60;
      const timeStr = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
      const taskTitle = state.activeTask?.title ? ` [${cleanTaskTitle(state.activeTask.title)}]` : "";
      const icon = state.mode === "focus" ? "🍅" : state.mode === "shortBreak" ? "☕" : "🌴";
      this.pomodoroStatusBarItem.setText(`${icon} ${timeStr}${taskTitle}`);
      this.pomodoroStatusBarItem.removeClass("is-hidden");
    } else {
      this.pomodoroStatusBarItem.addClass("is-hidden");
    }
  }

  async logPomodoroToDailyNote(session: any): Promise<boolean> {
    const today = todayInZone(this.settings.timeZone);
    const jalaliKey = gregorianDateKeyToJalali(today);
    if (!jalaliKey) return false;

    const folder = this.settings.dailyNoteFolder.replace(/^[\\/]+|[\\/]+$/g, "");
    const expectedPath = `${folder}/${jalaliKey}.md`;

    let file = this.app.vault.getAbstractFileByPath(expectedPath);
    if (!(file instanceof TFile)) {
      const mdFiles = this.app.vault.getMarkdownFiles();
      file = mdFiles.find(f => f.path.startsWith(folder) && f.basename === jalaliKey) ?? null;
    }

    if (file instanceof TFile) {
      const original = await this.app.vault.read(file);
      const line = formatPomodoroLogEntry(session, this.settings.timeZone);
      const updated = appendPomodoroLogToDailyNoteMarkdown(original, line);
      await this.app.vault.modify(file, updated);
      new Notice(`جلسه تمرکز در یادداشت روزانه (${file.name}) ثبت شد.`);
      return true;
    }

    return false;
  }

  getCacheTasks(): TickTickTask[] {
    return this.cache.tasks;
  }

  getCacheHabits(): TickTickHabit[] {
    return this.cache.habits;
  }

  getCacheProjects(): TickTickProject[] {
    return this.cache.projects;
  }

  openMorningBriefing() {
    new MorningBriefingModal(this.app, this).open();
  }

  openCanvasExportModal() {
    new CanvasExportModal(this.app, this).open();
  }

  async logMorningBriefingToDailyNote(briefingMarkdown: string): Promise<boolean> {
    const today = todayInZone(this.settings.timeZone);
    const jalaliKey = gregorianDateKeyToJalali(today);
    if (!jalaliKey) return false;

    const folder = this.settings.dailyNoteFolder.replace(/^[\\/]+|[\\/]+$/g, "");
    const expectedPath = `${folder}/${jalaliKey}.md`;

    let file = this.app.vault.getAbstractFileByPath(expectedPath);
    if (!(file instanceof TFile)) {
      const mdFiles = this.app.vault.getMarkdownFiles();
      file = mdFiles.find(f => f.path.startsWith(folder) && f.basename === jalaliKey) ?? null;
    }

    if (file instanceof TFile) {
      const original = await this.app.vault.read(file);
      const updated = injectBriefingIntoDailyNote(original, briefingMarkdown);
      await this.app.vault.modify(file, updated);
      new Notice(`پیشخوان صبحگاهی در یادداشت روزانه (${file.name}) ثبت شد.`);
      return true;
    } else {
      const fullPath = `${folder ? folder + '/' : ''}${jalaliKey}.md`;
      await this.app.vault.create(fullPath, briefingMarkdown);
      new Notice(`یادداشت روزانه (${jalaliKey}.md) ایجاد و پیشخوان صبحگاهی در آن درج شد.`);
      return true;
    }
  }

  async openControlPage(screen: ControlScreen) {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: CONTROL_VIEW_TYPE, active: true, state: { screen } });
  }

  openQuickCaptureModal() {
    new QuickCaptureModal(this.app, {
      projects: async () => this.cache.projects.length ? this.cache.projects : this.client().listProjects(),
      timeZone: this.settings.timeZone,
      createTask: async (payload: Partial<TickTickTask>) => this.createTask(toTaskPayload(payload as any, this.settings.timeZone)),
    }).open();
  }

  openLocalHabitReviewModal() {
    new LocalHabitMigrationModal(this.app).open();
  }

  async renderTodayBlock(element: HTMLElement, dayOverride?: string) {
    element.replaceChildren();
    const root = element.createDiv({ cls: "daily-tasks-output ticktick-task-grid" });
    try {
      const client = this.client();
      const day = dayOverride ?? todayInZone(this.settings.timeZone);
      const toolbar = root.createDiv({ cls: "daily-task-toolbar" });
      const addButton = toolbar.createEl("button", {
        cls: "daily-task-add tb-action-add-task",
        attr: { type: "button", "aria-label": "افزودن تسک جدید" }
      });
      const addIcon = addButton.createSpan({ cls: "ticktick-btn-icon" });
      setIcon(addIcon, "plus");
      addButton.createSpan({ text: "+ تسک جدید" });
      addButton.addEventListener("click", async () => {
        addButton.disabled = true;
        try {
          const res = await this.createTaskFromSurface({ dueDate: day });
          if (res) {
            new Notice("تسک به TickTick اضافه شد.");
            await this.renderTodayBlock(element, dayOverride);
          }
        } catch (error) {
          new Notice(error instanceof Error ? error.message : "افزودن تسک ناموفق بود.");
        } finally {
          addButton.disabled = false;
        }
      });
      const tasks = await this.tasksForDay(day);
      if (!tasks.length) {
        root.createDiv({ cls: "daily-task-empty", text: "تسکی برای امروز یا قبل از آن نیست." });
        return;
      }
      const cards = root.createDiv({ cls: "ticktick-task-cards" });
      for (const task of tasks) {
        const title = cleanTaskTitle(task.title);
        const row = cards.createDiv({ cls: "daily-task-row ticktick-task-card" });
        row.dataset.taskId = String(task.id);
        const check = row.createEl("input", { cls: "daily-task-checkbox", type: "checkbox", attr: { "aria-label": `انجام ${title}` } });
        const body = row.createDiv({ cls: "daily-task-main" });
        body.createSpan({ cls: "daily-task-title", text: title });
        appendChecklistSummary(body, task, this.settings.experimentalChecklistReadOnly);
        const taskDesc = cleanTaskDescription(task.desc || task.content);
        let description: HTMLElement | null = null;
        if (taskDesc && taskDesc.trim()) {
          description = body.createDiv({ cls: "daily-task-description is-hidden" });
          const descComp = new Component();
          descComp.load();
          await MarkdownRenderer.render(this.app, taskDesc, description, "", descComp);
        }
        const due = toDateKey(task.dueDate, task.timeZone || this.settings.timeZone) ?? "";
        const start = toDateKey(task.startDate, task.timeZone || this.settings.timeZone) ?? "";
        row.createSpan({ cls: `daily-task-date${due && due < day ? " is-overdue" : ""}`, text: formatTaskSchedule(start, due, day) });
        const actions = row.createDiv({ cls: "daily-task-actions" });
        if (description) {
          const descriptionButton = actions.createEl("button", { cls: "daily-task-action mod-icon", attr: { "aria-label": "توضیحات" } });
          setIcon(descriptionButton, "file-text");
          descriptionButton.addEventListener("click", () => {
            const hidden = description!.hasClass("is-hidden");
            description!.toggleClass("is-hidden", !hidden);
          });
        }
        const edit = actions.createEl("button", { cls: "daily-task-action mod-icon", attr: { "aria-label": "ویرایش" } });
        setIcon(edit, "pencil");
        const remove = actions.createEl("button", { cls: "daily-task-action is-danger mod-icon", attr: { "aria-label": "حذف" } });
        setIcon(remove, "trash-2");
        check.addEventListener("change", async () => {
          check.disabled = true;
          row.addClass("is-completed");
          try {
            await this.completeTask(task, element);
            new Notice("نوبت تسک در TickTick تکمیل شد.");
            row.addClass("is-leaving");
            setTimeout(() => {
              row.remove();
              if (!cards.querySelectorAll(".daily-task-row:not(.is-leaving)").length) {
                cards.remove();
                root.createDiv({ cls: "daily-task-empty", text: "تسکی برای امروز یا قبل از آن نیست." });
              }
              if (this.taskBlocks.has(element)) {
                this.taskBlockSignatures.set(element, this.taskBlockSignature(dayOverride));
              }
            }, 220);
          } catch (error) {
            row.removeClass("is-completed");
            check.checked = false;
            check.disabled = false;
            new Notice(error instanceof Error ? error.message : "تکمیل تسک ناموفق بود.");
          }
        });
        edit.addEventListener("click", async () => {
          try {
            const res = await this.editTaskFromSurface(task);
            if (res) {
              new Notice("تسک در TickTick ویرایش شد.");
              await this.renderTodayBlock(element, dayOverride);
            }
          } catch (error) {
            new Notice(error instanceof Error ? error.message : "ویرایش تسک ناموفق بود.");
          }
        });
        remove.addEventListener("click", async () => {
          if (!await confirmDelete(this.app, title)) return;
          row.addClass("is-leaving");
          try {
            await this.deleteTask(task, element);
            new Notice("تسک از TickTick حذف شد.");
            setTimeout(() => {
              row.remove();
              if (!cards.querySelectorAll(".daily-task-row:not(.is-leaving)").length) {
                cards.remove();
                root.createDiv({ cls: "daily-task-empty", text: "تسکی برای امروز یا قبل از آن نیست." });
              }
              if (this.taskBlocks.has(element)) {
                this.taskBlockSignatures.set(element, this.taskBlockSignature(dayOverride));
              }
            }, 220);
          } catch (error) {
            row.removeClass("is-leaving");
            new Notice(error instanceof Error ? error.message : "حذف تسک ناموفق بود.");
          }
        });
      }
    } catch (error) {
      root.createEl("p", { text: error instanceof Error ? error.message : "اتصال TickTick آماده نیست." });
    } finally {
      if (this.taskBlocks.has(element)) this.taskBlockSignatures.set(element, this.taskBlockSignature(dayOverride));
    }
  }

  async renderHabitBlock(element: HTMLElement, dashboard = false, dayOverride?: string) {
    element.replaceChildren();
    // Do not let an older optimistic click hide a check-in made directly in
    // TickTick. Each render is a fresh read of TickTick's current state.
    this.habitCheckinCache.clear();
    const today = todayInZone(this.settings.timeZone);
    const state = dashboard ? this.dashboardStates.get(element) ?? { day: dayOverride ?? today, mode: "day" as DashboardMode } : null;
    if (dashboard) this.dashboardStates.set(element, state!);
    const root = element.createDiv({ cls: dashboard ? `daily-habit-list ticktick-dashboard-habits ticktick-dashboard-mode-${state!.mode}` : "daily-habit-list" });
    try {
      const client = this.client();
      const day = state?.day ?? dayOverride ?? today;
      const historyDays = state?.mode === "week" ? 7 : state?.mode === "month" ? 30 : state?.mode === "stats" ? 28 : 1;
      let habits = this.hasCache()
        ? dashboard ? this.cachedHabitsWithHistory(day, historyDays) : this.cachedHabitsForDay(day)
        : dashboard ? await client.habitsWithHistory(day, historyDays) : await client.habitsForDay(day);
      const webCheckins = this.hasCache() ? null : await this.webHabitCheckins(habits.map((habit: { id: string }) => habit.id), day, historyDays);
      if (webCheckins) habits = habits.map((habit: Partial<TickTickHabit> & { id: string; history?: Array<{ date: string; value?: number; completed?: boolean }> }) => {
        const entries = (webCheckins.get(habit.id) ?? []) as Array<{ stamp: number; value: number; goal: number; status: number }>;
        const checkin = entries.find((entry: { stamp: number }) => entry.stamp === Number(day.replaceAll("-", ""))) ?? habit.checkin;
        const goal = resolveHabitGoal(habit);
        const history = habit.history?.map(entry => {
          const recorded = entries.find((item: { stamp: number }) => item.stamp === Number(entry.date.replaceAll("-", "")));
          if (!recorded) return entry;
          const value = Number(recorded.value ?? 0);
          return { ...entry, value, completed: recorded.status === 2 || value >= goal };
        });
        return { ...habit, checkin, ...(history ? { history } : {}) };
      });
      if (dashboard && state?.mode === "day") habits = habits.filter((habit: { history?: Array<{ date: string }> }) => habit.history?.some((entry: { date: string }) => entry.date === day));
      if (dashboard) {
        const controls = root.createDiv({ cls: "ticktick-dashboard-controls" });
        const tabs = controls.createDiv({ cls: "ticktick-dashboard-tabs" });
        const modes: Array<[DashboardMode, string]> = [["day", "روز"], ["week", "هفته"], ["month", "ماه"]];
        for (const [mode, label] of modes) {
          const button = tabs.createEl("button", { text: label, cls: mode === state!.mode ? "is-active" : "", attr: { type: "button" } });
          button.addEventListener("click", () => {
            this.dashboardStates.set(element, { ...state!, mode });
            void this.renderHabitBlock(element, true);
          });
        }
        const addHabitBtn = controls.createEl("button", {
          cls: "mod-cta ticktick-dashboard-add-habit-btn",
          text: "+ افزودن عادت",
          attr: { type: "button", title: "افزودن عادت جدید به TickTick" }
        });
        addHabitBtn.addEventListener("click", () => {
          void this.openHabitEditor();
        });
        const navigator = controls.createDiv({ cls: "ticktick-dashboard-date" });
        const previous = navigator.createEl("button", { cls: "mod-icon", attr: { type: "button", "aria-label": "روز قبل", title: "روز قبل" } });
        setIcon(previous, "chevron-left");
        const now = navigator.createEl("button", { text: "امروز", attr: { type: "button" } });
        navigator.createEl("strong", { text: new Intl.DateTimeFormat("fa-IR-u-ca-persian", { weekday: "long", year: "numeric", month: "long", day: "numeric" }).format(new Date(`${day}T12:00:00`)) });
        const next = navigator.createEl("button", { cls: "mod-icon", attr: { type: "button", "aria-label": "روز بعد", title: "روز بعد" } });
        setIcon(next, "chevron-right");
        previous.addEventListener("click", () => {
          this.dashboardStates.set(element, { ...state!, day: shiftIsoDay(day, -1) });
          void this.renderHabitBlock(element, true);
        });
        now.addEventListener("click", () => {
          this.dashboardStates.set(element, { ...state!, day: today });
          void this.renderHabitBlock(element, true);
        });
        next.addEventListener("click", () => {
          this.dashboardStates.set(element, { ...state!, day: shiftIsoDay(day, 1) });
          void this.renderHabitBlock(element, true);
        });
      }
      if (!habits.length) {
        root.createDiv({ cls: "daily-habit-empty", text: day === today ? "عادتی برای امروز در TickTick نیست." : "عادتی برای این تاریخ در TickTick نیست." });
        return;
      }
      if (dashboard) habits.sort((left: TickTickHabit, right: TickTickHabit) => habitDashboardGroup(left).localeCompare(habitDashboardGroup(right), "fa") || habitDashboardSection(left).localeCompare(habitDashboardSection(right), "fa"));
      const cards = dashboard ? null : root.createDiv({ cls: "daily-habit-cards" });
      const dashboardGroups = new Map<string, HTMLElement>();
      for (const habit of habits) {
        let cardHost: HTMLElement | null = cards;
        if (dashboard) {
          const group = habitDashboardGroup(habit);
          cardHost = dashboardGroups.get(group) ?? null;
          if (!cardHost) {
            const groupShell = root.createDiv({ cls: "ticktick-dashboard-group" });
            const groupTitle = groupShell.createDiv({ cls: "ticktick-dashboard-group-title" });
            groupTitle.createSpan({ text: habitDashboardGroupLabel(group) });
            groupTitle.createSpan({ text: "•" });
            cardHost = groupShell.createDiv({ cls: "ticktick-dashboard-cards" });
            dashboardGroups.set(group, cardHost);
          }
        }
        const streak = habitStreak(habit.history ?? []);
        const historyComplete = (habit.history ?? []).filter((entry: { completed: boolean }) => entry.completed).length;
        const showHistoryDots = Boolean(dashboard && state?.mode !== "day" && habit.history?.length);

        renderUnifiedHabitCard(cardHost!, {
          habit,
          day,
          variant: dashboard ? "dashboard" : "board",
          streak,
          historyComplete,
          historyTotal: habit.history?.length ?? 0,
          showHistoryDots,
          onCheckIn: async (h, d) => {
            const goal = resolveHabitGoal(h);
            const currentValue = Number(h.checkin?.value ?? 0);
            const completed = h.checkin?.status === 2 || currentValue >= goal;
            const step = Math.max(1, Number(h.step ?? 1));
            const nextValue = completed ? 0 : Math.min(goal, currentValue + step);
            const nextStatus = completed ? 0 : nextValue >= goal ? 2 : undefined;
            await this.checkInHabit(h.id, d, {
              value: nextValue,
              goal,
              status: nextStatus,
            });
            new Notice(completed ? "ثبت امروز عادت در TickTick برداشته شد." : nextStatus === 2 ? "عادت در TickTick کامل شد." : `یک مرحله ثبت شد: ${nextValue}/${goal}`);
            await this.renderHabitBlock(element, dashboard, dayOverride);
          },
          onOpenDetails: (h, d) => {
            new HabitDetailsModal(this.app, h, {
              firstWeekday: 6,
              habits: (dayKey: string) => this.cachedHabitsForDay(dayKey),
              habitHistory: (habitId, from, to) => this.cachedHabitHistoryRange(habitId, from, to),
              setHabitProgress: async (habitItem, dayKey, val, goalVal) => {
                await this.checkInHabit(String(habitItem.id), dayKey, { value: Math.max(0, val), goal: Math.max(1, goalVal), status: val >= goalVal ? 2 : undefined });
                await this.renderHabitBlock(element, dashboard, dayOverride);
              },
              onEditHabit: (habitItem) => {
                void this.openHabitEditor(habitItem);
              }
            }, d).open();
          },
          onEditHabit: (h) => {
            void this.openHabitEditor(h);
          }
        });
      }
    } catch (error) {
      root.createEl("p", { text: error instanceof Error ? error.message : "اتصال TickTick آماده نیست." });
    } finally {
      const context = this.habitBlocks.get(element);
      if (context) this.habitBlockSignatures.set(element, this.habitBlockSignature(element, context));
    }
  }

  async renderRecurringBlock(element: HTMLElement) {
    element.replaceChildren();
    const root = element.createDiv({ cls: "ticktick-recurring-board" });
    try {
      const tasks = (await this.recurringTasks()).filter(task => Boolean(
        toDateKey(task.startDate, task.timeZone || this.settings.timeZone)
        || toDateKey(task.dueDate, task.timeZone || this.settings.timeZone),
      ));
      const groups: Array<[("daily" | "weekly" | "monthly" | "yearly")[], string]> = [[["daily"], "روزانه"], [["weekly"], "هفتگی"], [["monthly"], "ماهانه"], [["yearly"], "سالانه"]];
      const today = todayInZone(this.settings.timeZone);
      for (const [kinds, label] of groups) {
        const items = tasks.filter(task => {
          const kind = recurringTaskKind(task);
          return kind !== "other" && kinds.includes(kind);
        });
        const column = root.createDiv({ cls: `ticktick-recurring-column ticktick-recurring-${kinds[0]}` });
        const heading = column.createDiv({ cls: "ticktick-recurring-column-heading" });
        heading.createSpan({ text: label });
        heading.createEl("small", { text: String(items.length) });
        if (!items.length) {
          column.createDiv({ cls: "ticktick-recurring-empty", text: "موردی ندارد." });
          continue;
        }
        const projectListColor = (name: string) => {
          const map: Record<string, string> = { "برنامه‌ریزی": "#3b82f6", "شخصی": "#10b981", "مدیریت مالی": "#f59e0b", "فروشگاه": "#8b5cf6", "توسن‌تکنیو": "#0ea5e9" };
          return map[name] || "var(--interactive-accent)";
        };
        for (const task of items) {
          const card = column.createEl("button", { cls: "ticktick-recurring-card", attr: { type: "button", "aria-label": `ویرایش ${cleanTaskTitle(task.title)}` } });
          card.style.setProperty("--card-tone", projectListColor(task.projectName ?? ""));
          card.createDiv({ cls: "ticktick-recurring-title", text: cleanTaskTitle(task.title) });
          const meta = card.createDiv({ cls: "ticktick-recurring-meta" });
          meta.createDiv({ cls: "ticktick-recurring-project", text: task.projectName ?? "بدون لیست" });
          
          const due = toDateKey(task.dueDate, task.timeZone || this.settings.timeZone);
            const start = toDateKey(task.startDate, task.timeZone || this.settings.timeZone);
            const repeatDays = parseRecurringDays(task.repeatFlag, due || start || "");
            if (repeatDays) meta.createDiv({ cls: "ticktick-recurring-days", text: repeatDays });
          const dateStr = formatRecurringTaskSchedule(start || "", due || "", today);
          meta.createDiv({ cls: "ticktick-recurring-date", text: dateStr ? `نوبت بعدی: ${dateStr}` : "بدون تاریخ" });
          card.addEventListener("click", async () => {
            card.disabled = true;
            try {
              const res = await this.editTaskFromSurface(task);
              if (res) {
                new Notice("تسک تکرارشونده در TickTick ویرایش شد.");
                await this.renderRecurringBlock(element);
              }
            } catch (error) {
              new Notice(error instanceof Error ? error.message : "ویرایش تسک ناموفق بود.");
            } finally { card.disabled = false; }
          });
        }
      }
    } catch (error) {
      root.createEl("p", { text: error instanceof Error ? error.message : "اتصال TickTick آماده نیست." });
    }
  }
}
