import { App, Modal, Notice, setIcon } from "obsidian";
import {
  POMODORO_MODES,
  createPomodoroState,
  startFocusSession,
  tickPomodoro,
  pausePomodoro,
  resumePomodoro,
  resetPomodoro,
  skipPomodoro,
} from "../core/pomodoro-engine.js";
import { cleanTaskTitle } from "./helpers";
import { toDateKey, todayInZone } from "../core/date.js";
import { shiftCalendarDay } from "../core/calendar-range.js";
import type { TickTickTask, FocusSessionRecord, PomodoroSettings } from "./types";

export type AmbientSoundType = "off" | "white" | "brown" | "rain";
export type FocusTimerKind = "pomodoro" | "stopwatch";

export interface PomodoroHost {
  app: App;
  timeZone: string;
  dailyNoteFolder: string;
  tasks: () => TickTickTask[];
  updateTask: (mutation: Partial<TickTickTask>) => Promise<any>;
  completeTask?: (task: TickTickTask) => Promise<any>;
  logPomodoroToDailyNote: (session: any) => Promise<boolean>;
  onSessionRecorded?: (record: FocusSessionRecord) => Promise<boolean | void> | void;
  getFocusHistory?: () => FocusSessionRecord[];
  getFocusQueue?: () => string[];
  saveFocusQueue?: (ids: string[]) => Promise<void>;
  getPomodoroSettings?: () => PomodoroSettings;
  savePomodoroSettings?: (next: PomodoroSettings) => Promise<void>;
  fetchWebFocusStats?: () => Promise<any | null>;
  onStateChanged?: (state: any) => void;
}

export interface PomodoroState {
  mode: string;
  timerKind: FocusTimerKind;
  elapsedSeconds: number;
  activeTask: TickTickTask | null;
  totalSeconds: number;
  remainingSeconds: number;
  isRunning: boolean;
  completedPomodoros: number;
  settings: PomodoroSettings;
  history: any[];
}

class AmbientSoundEngine {
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private gain: GainNode | null = null;
  private current: AmbientSoundType = "off";

  play(kind: AmbientSoundType, volume = 0.25) {
    this.stop();
    if (kind === "off") return;
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = this.ctx ?? new AudioCtx();
      if (this.ctx.state === "suspended") void this.ctx.resume();

      const sampleRate = this.ctx.sampleRate;
      const length = sampleRate * 2;
      const buffer = this.ctx.createBuffer(1, length, sampleRate);
      const data = buffer.getChannelData(0);

      let lastOut = 0;
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1;
        if (kind === "white") {
          data[i] = white * 0.45;
        } else if (kind === "brown") {
          data[i] = (lastOut + 0.02 * white) / 1.02;
          lastOut = data[i];
          data[i] *= 2.4;
        } else {
          // Soft rain: filtered pink/brown blend
          data[i] = (lastOut + 0.08 * white) / 1.08;
          lastOut = data[i];
          data[i] *= 1.3;
        }
      }

      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;

      const gain = this.ctx.createGain();
      gain.gain.value = Math.max(0, Math.min(1, volume)) * 0.4;

      if (kind === "rain") {
        const filter = this.ctx.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.value = 1100;
        source.connect(filter);
        filter.connect(gain);
      } else {
        source.connect(gain);
      }
      gain.connect(this.ctx.destination);
      source.start();

      this.source = source;
      this.gain = gain;
      this.current = kind;
    } catch {
      // silent fallback
    }
  }

  setVolume(volume: number) {
    if (this.gain) {
      this.gain.gain.value = Math.max(0, Math.min(1, volume)) * 0.4;
    }
  }

  getCurrent(): AmbientSoundType {
    return this.current;
  }

  stop() {
    try {
      this.source?.stop();
      this.source?.disconnect();
    } catch {
      // ignore
    }
    this.source = null;
    this.gain = null;
    this.current = "off";
  }
}

export class PomodoroTimerService {
  private state: PomodoroState;
  private timerId: number | null = null;
  private listeners = new Set<(state: any) => void>();
  private ambient = new AmbientSoundEngine();

  constructor(private host: PomodoroHost) {
    const initialSettings = host.getPomodoroSettings?.();
    const base = createPomodoroState(initialSettings ?? {}) as any;
    this.state = {
      ...base,
      timerKind: "pomodoro",
      elapsedSeconds: 0,
    };
  }

  getState() {
    return this.state;
  }

  subscribe(callback: (state: any) => void): () => void {
    this.listeners.add(callback);
    callback(this.state);
    return () => this.listeners.delete(callback);
  }

  private notify() {
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // Listener safety
      }
    }
    this.host.onStateChanged?.(this.state);
  }

  setTimerKind(kind: FocusTimerKind) {
    if (this.state.timerKind === kind) return;
    this.state.timerKind = kind;
    this.state.isRunning = false;
    this.state.elapsedSeconds = 0;
    this.state.mode = POMODORO_MODES.IDLE;
    this.state.totalSeconds = this.state.settings.focusMinutes * 60;
    this.state.remainingSeconds = this.state.totalSeconds;
    this.notify();
  }

  setAmbient(kind: AmbientSoundType, volume?: number) {
    const nextVol = volume ?? this.state.settings.ambientVolume ?? 0.25;
    this.state.settings = { ...this.state.settings, ambientSound: kind, ambientVolume: nextVol };
    this.ambient.play(kind, nextVol);
    void this.host.savePomodoroSettings?.(this.state.settings);
    this.notify();
  }

  setAmbientVolume(volume: number) {
    this.state.settings = { ...this.state.settings, ambientVolume: volume };
    this.ambient.setVolume(volume);
    void this.host.savePomodoroSettings?.(this.state.settings);
  }

  start(task: TickTickTask | null = null) {
    if (this.state.timerKind === "stopwatch") {
      this.state.activeTask = task ?? this.state.activeTask;
      this.state.mode = POMODORO_MODES.FOCUS;
      this.state.isRunning = true;
      this.ensureTicker();
      this.notify();
      return;
    }
    this.state = {
      ...(startFocusSession(this.state, (task ?? this.state.activeTask) as any) as any),
      timerKind: "pomodoro",
      elapsedSeconds: 0,
    };
    this.ensureTicker();
    this.notify();
  }

  pause() {
    this.state = {
      ...(pausePomodoro(this.state) as any),
      timerKind: this.state.timerKind,
      elapsedSeconds: this.state.elapsedSeconds,
    };
    this.notify();
  }

  resume() {
    this.state = {
      ...(resumePomodoro(this.state) as any),
      timerKind: this.state.timerKind,
      elapsedSeconds: this.state.elapsedSeconds,
    };
    this.ensureTicker();
    this.notify();
  }

  reset() {
    this.state = {
      ...(resetPomodoro(this.state) as any),
      timerKind: this.state.timerKind,
      elapsedSeconds: 0,
    };
    this.notify();
  }

  skip() {
    if (this.state.timerKind === "stopwatch") {
      void this.finishStopwatchSession();
      return;
    }
    this.state = {
      ...(skipPomodoro(this.state) as any),
      timerKind: "pomodoro",
      elapsedSeconds: 0,
    };
    this.ensureTicker();
    this.notify();
  }

  async finishStopwatchSession() {
    const minutes = Math.max(1, Math.round(this.state.elapsedSeconds / 60));
    if (this.state.elapsedSeconds < 30) {
      new Notice("حداقل ۳۰ ثانیه تمرکز برای ثبت جلسه نیاز است.");
      return;
    }
    const session = {
      task: this.state.activeTask,
      durationMinutes: minutes,
      completedAt: new Date().toISOString(),
      mode: "stopwatch" as const,
    };
    this.state.isRunning = false;
    this.state.mode = POMODORO_MODES.IDLE;
    this.state.elapsedSeconds = 0;
    this.notify();
    await this.handleFocusCompleted(session);
  }

  setPreset(focusMinutes: number, shortBreakMinutes: number, longBreakMinutes?: number) {
    const nextSettings: PomodoroSettings = {
      ...this.state.settings,
      focusMinutes,
      shortBreakMinutes,
      longBreakMinutes: longBreakMinutes ?? this.state.settings.longBreakMinutes ?? 15,
    };
    const base = createPomodoroState(nextSettings) as any;
    this.state = {
      ...base,
      activeTask: this.state.activeTask,
      completedPomodoros: this.state.completedPomodoros,
      timerKind: "pomodoro",
      elapsedSeconds: 0,
    };
    void this.host.savePomodoroSettings?.(nextSettings);
    this.notify();
  }

  updateSettings(patch: Partial<PomodoroSettings>) {
    const nextSettings: PomodoroSettings = {
      ...this.state.settings,
      ...patch,
    };
    this.state.settings = nextSettings;
    if (!this.state.isRunning && this.state.mode === POMODORO_MODES.IDLE && this.state.timerKind === "pomodoro") {
      this.state.totalSeconds = nextSettings.focusMinutes * 60;
      this.state.remainingSeconds = this.state.totalSeconds;
    }
    void this.host.savePomodoroSettings?.(nextSettings);
    this.notify();
  }

  setTask(task: TickTickTask | null) {
    this.state.activeTask = task;
    this.notify();
  }

  private ensureTicker() {
    if (this.timerId !== null) return;
    this.timerId = window.setInterval(() => {
      if (!this.state.isRunning) return;

      if (this.state.timerKind === "stopwatch") {
        this.state.elapsedSeconds += 1;
        this.notify();
        return;
      }

      const { state, event, session } = tickPomodoro(this.state, 1);
      this.state = {
        ...(state as any),
        timerKind: "pomodoro",
        elapsedSeconds: 0,
      };
      this.notify();

      if (event === "focusCompleted" && session) {
        void this.handleFocusCompleted({ ...session, mode: "pomodoro" });
      } else if (event === "breakCompleted") {
        new Notice("زمان استراحت به پایان رسید! آماده جلسه تمرکز بعدی؟ 🍅");
        this.playChime();
      }
    }, 1000);
  }

  private async handleFocusCompleted(session: any) {
    this.playChime();
    new Notice(`جلسه تمرکز ${session.durationMinutes} دقیقه‌ای تکمیل شد! 👏`);

    // 1. Increment pomodoro count on task if set
    if (session.task?.id) {
      const curCount = Number((session.task as any).pomodoroCount ?? 0);
      try {
        await this.host.updateTask({
          id: session.task.id,
          pomodoroCount: curCount + 1
        } as any);
      } catch {
        // non-blocking
      }
    }

    // 2. Persist session to Focus History (and sync to TickTick Web API if enabled)
    if (this.host.onSessionRecorded) {
      try {
        await this.host.onSessionRecorded({
          id: crypto.randomUUID(),
          taskId: session.task?.id ? String(session.task.id) : undefined,
          taskTitle: session.task?.title ? String(session.task.title) : undefined,
          durationMinutes: Number(session.durationMinutes ?? 25),
          completedAt: String(session.completedAt ?? new Date().toISOString()),
          mode: session.mode === "stopwatch" ? "stopwatch" : "pomodoro",
        });
      } catch {
        // non-blocking
      }
    }

    // 3. Auto-log into today's Jalali Daily Note
    try {
      await this.host.logPomodoroToDailyNote(session);
    } catch {
      // non-blocking
    }
  }

  private playChime() {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.15);
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.6);

      osc.start(now);
      osc.stop(now + 0.6);
    } catch {
      // silent
    }
  }

  destroy() {
    this.ambient.stop();
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.listeners.clear();
  }
}

export class PomodoroModal extends Modal {
  private unsubscribe: (() => void) | null = null;
  private activeTab: "timer" | "queue" | "stats" | "settings" = "timer";
  private queueSearch = "";

  constructor(app: App, private service: PomodoroTimerService, private host: PomodoroHost) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("ticktick-pomodoro-modal", "ticktick-focus-suite-modal");
    this.render();
    this.unsubscribe = this.service.subscribe(() => {
      this.updateView();
    });
  }

  onClose() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.contentEl.empty();
  }

  private render() {
    this.contentEl.empty();
    const root = this.contentEl.createDiv({ cls: "ticktick-pomodoro-container" });

    // ─── Top Suite Navigation Tabs ───
    const nav = root.createDiv({ cls: "ticktick-focus-tabs" });
    for (const [id, label] of [
      ["timer", "تایمر"],
      ["queue", "صف تسک‌ها"],
      ["stats", "آمار و تاریخچه"],
      ["settings", "تنظیمات و صدا"],
    ] as Array<[typeof this.activeTab, string]>) {
      const btn = nav.createEl("button", {
        cls: `ticktick-focus-tab-btn ${this.activeTab === id ? "is-active" : ""}`,
        text: label,
        attr: { type: "button" }
      });
      btn.addEventListener("click", () => {
        this.activeTab = id;
        this.render();
      });
    }

    if (this.activeTab === "timer") this.renderTimerTab(root);
    else if (this.activeTab === "queue") this.renderQueueTab(root);
    else if (this.activeTab === "stats") this.renderStatsTab(root);
    else this.renderSettingsTab(root);

    this.updateView();
  }

  private renderTimerTab(root: HTMLElement) {
    const st = this.service.getState();

    // Kind switch (Pomodoro / Stopwatch)
    const kindRow = root.createDiv({ cls: "ticktick-focus-kind-row" });
    for (const [kind, label] of [["pomodoro", "پومودورو"], ["stopwatch", "کرونومتر"]] as Array<[FocusTimerKind, string]>) {
      const btn = kindRow.createEl("button", {
        cls: `ticktick-pomodoro-preset-btn ${st.timerKind === kind ? "is-active" : ""}`,
        text: label,
        attr: { type: "button" }
      });
      btn.addEventListener("click", () => {
        this.service.setTimerKind(kind);
        this.render();
      });
    }

    // Mode Badge & Session Dots
    root.createDiv({ cls: "ticktick-pomodoro-badge" });
    root.createDiv({ cls: "ticktick-pomodoro-sessions" });

    // Timer Display
    root.createDiv({ cls: "ticktick-pomodoro-timer-display" });

    // Progress Bar
    const progWrap = root.createDiv({ cls: "ticktick-pomodoro-progress-wrap" });
    progWrap.createDiv({ cls: "ticktick-pomodoro-progress-bar" });

    // Active Task Card + Quick Complete
    const taskWrap = root.createDiv({ cls: "ticktick-pomodoro-task-card" });
    const openTasks = this.host.tasks().filter(t => Number(t.status ?? 0) === 0);
    const select = taskWrap.createEl("select", { cls: "ticktick-matrix-project-select ticktick-input-full-width" });
    select.createEl("option", { value: "", text: "بدون تسک انتخابی (تمرکز آزاد)" });
    for (const t of openTasks.slice(0, 150)) {
      const opt = select.createEl("option", { value: String(t.id), text: cleanTaskTitle(t.title || "بدون عنوان") });
      if (st.activeTask && String(st.activeTask.id) === String(t.id)) opt.selected = true;
    }
    select.addEventListener("change", () => {
      const found = openTasks.find(t => String(t.id) === select.value) ?? null;
      this.service.setTask(found);
      this.render();
    });

    if (st.activeTask && this.host.completeTask) {
      const doneBtn = taskWrap.createEl("button", { cls: "ticktick-pomodoro-btn-subtle", text: "✓ تکمیل تسک" });
      doneBtn.addEventListener("click", async () => {
        if (!st.activeTask) return;
        await this.host.completeTask?.(st.activeTask);
        new Notice(`تسک «${cleanTaskTitle(st.activeTask.title || "")}» تکمیل شد.`);
        this.service.setTask(null);
        this.render();
      });
    }

    // Controls
    const controls = root.createDiv({ cls: "ticktick-pomodoro-controls" });
    const resetBtn = controls.createEl("button", { cls: "ticktick-pomodoro-btn-subtle", text: "بازنشانی" });
    resetBtn.addEventListener("click", () => this.service.reset());

    const mainBtn = controls.createEl("button", { cls: "ticktick-pomodoro-btn-main" });
    mainBtn.addEventListener("click", () => {
      const cur = this.service.getState();
      if (!cur.isRunning) {
        if (cur.timerKind === "pomodoro" && cur.remainingSeconds < cur.totalSeconds && cur.mode !== POMODORO_MODES.IDLE) {
          this.service.resume();
        } else {
          this.service.start(cur.activeTask);
        }
      } else {
        this.service.pause();
      }
    });

    const skipBtn = controls.createEl("button", {
      cls: "ticktick-pomodoro-btn-subtle",
      text: st.timerKind === "stopwatch" ? "ثبت جلسه" : "رد کردن"
    });
    skipBtn.addEventListener("click", () => this.service.skip());

    // Presets (Pomodoro only)
    if (st.timerKind === "pomodoro") {
      const presets = root.createDiv({ cls: "ticktick-pomodoro-presets" });
      for (const [f, b, l, label] of [
        [15, 3, 10, "۱۵ / ۳ سریع"],
        [25, 5, 15, "۲۵ / ۵ استاندارد"],
        [50, 10, 20, "۵۰ / ۱۰ عمیق"],
        [90, 20, 30, "۹۰ / ۲۰ الترادیان"],
      ] as Array<[number, number, number, string]>) {
        const btn = presets.createEl("button", { cls: "ticktick-pomodoro-preset-btn", text: label });
        btn.addEventListener("click", () => this.service.setPreset(f, b, l));
      }
    }
  }

  private renderQueueTab(root: HTMLElement) {
    const queueIds = new Set(this.host.getFocusQueue ? this.host.getFocusQueue() : []);
    const allOpen = this.host.tasks().filter(t => Number(t.status ?? 0) === 0);
    const taskMap = new Map(allOpen.map(t => [String(t.id), t]));

    const search = root.createEl("input", {
      type: "search",
      cls: "ticktick-title-input",
      placeholder: "جست‌وجو و افزودن تسک به صف تمرکز...",
      value: this.queueSearch
    });
    search.dir = "rtl";
    search.addEventListener("input", () => {
      this.queueSearch = search.value;
      this.render();
    });

    const listWrap = root.createDiv({ cls: "ticktick-focus-queue-list" });
    if (queueIds.size > 0) {
      listWrap.createDiv({ cls: "ticktick-field-label", text: `در صف تمرکز (${queueIds.size})` });
      for (const id of queueIds) {
        const task = taskMap.get(id);
        if (!task) continue;
        const row = listWrap.createDiv({ cls: "ticktick-template-card" });
        row.createDiv({ cls: "ticktick-template-name", text: cleanTaskTitle(task.title || "بدون عنوان") });
        const btns = row.createDiv({ cls: "ticktick-template-actions" });
        const focusBtn = btns.createEl("button", { cls: "mod-cta", text: "تمرکز" });
        focusBtn.addEventListener("click", () => {
          this.service.setTask(task);
          this.service.start(task);
          this.activeTab = "timer";
          this.render();
        });
        const rmBtn = btns.createEl("button", { cls: "tb-btn-icon", attr: { "aria-label": "حذف از صف" } });
        setIcon(rmBtn, "x");
        rmBtn.addEventListener("click", async () => {
          queueIds.delete(id);
          await this.host.saveFocusQueue?.([...queueIds]);
          this.render();
        });
      }
    }

    const q = this.queueSearch.trim().toLowerCase();
    const candidates = allOpen.filter(t => !queueIds.has(String(t.id)) && (!q || String(t.title ?? "").toLowerCase().includes(q))).slice(0, 20);
    if (candidates.length > 0) {
      listWrap.createDiv({ cls: "ticktick-field-label", text: "افزودن از تسک‌های باز" });
      for (const task of candidates) {
        const row = listWrap.createDiv({ cls: "ticktick-template-card" });
        row.createDiv({ cls: "ticktick-template-name", text: cleanTaskTitle(task.title || "بدون عنوان") });
        const addBtn = row.createEl("button", { cls: "ticktick-pomodoro-btn-subtle", text: "+ صف" });
        addBtn.addEventListener("click", async () => {
          queueIds.add(String(task.id));
          await this.host.saveFocusQueue?.([...queueIds]);
          this.render();
        });
      }
    }
  }

  private renderStatsTab(root: HTMLElement) {
    const history = this.host.getFocusHistory ? this.host.getFocusHistory() : [];
    const todayKey = todayInZone(this.host.timeZone);
    const weekAgoMs = Date.now() - 7 * 86400000;
    let todaySessions = 0;
    let todayMinutes = 0;
    let weekSessions = 0;
    let weekMinutes = 0;
    for (const rec of history) {
      const dKey = toDateKey(rec.completedAt, this.host.timeZone);
      const ms = Date.parse(rec.completedAt);
      const mins = Number(rec.durationMinutes ?? 0);
      if (dKey === todayKey) { todaySessions++; todayMinutes += mins; }
      if (Number.isFinite(ms) && ms >= weekAgoMs) { weekSessions++; weekMinutes += mins; }
    }

    const stats = root.createDiv({ cls: "ticktick-pomodoro-stats-bar" });
    stats.createSpan({ text: `امروز: ${todaySessions} جلسه (${todayMinutes} دقیقه)` });
    stats.createSpan({ text: `·` });
    stats.createSpan({ text: `۷ روز اخیر: ${weekSessions} جلسه (${weekMinutes} دقیقه)` });

    // 7-day bar chart
    const dayKeys = Array.from({ length: 7 }, (_, i) => shiftCalendarDay(todayKey, i - 6));
    const minutesByDay = new Map<string, number>();
    for (const rec of history) {
      const key = toDateKey(rec.completedAt, this.host.timeZone);
      if (key) minutesByDay.set(key, (minutesByDay.get(key) ?? 0) + Number(rec.durationMinutes ?? 0));
    }
    const maxMin = Math.max(25, ...dayKeys.map(k => minutesByDay.get(k) ?? 0));
    const chart = root.createDiv({ cls: "ticktick-focus-chart" });
    for (const k of dayKeys) {
      const mins = minutesByDay.get(k) ?? 0;
      const barCol = chart.createDiv({ cls: "ticktick-focus-bar-col", attr: { title: `${k}: ${mins} دقیقه` } });
      const bar = barCol.createDiv({ cls: `ticktick-focus-bar ${mins > 0 ? "is-active" : ""}` });
      bar.setCssStyles({ height: `${Math.max(4, Math.round((mins / maxMin) * 100))}%` });
      barCol.createSpan({ cls: "ticktick-focus-bar-label", text: k.slice(8, 10) });
    }

    if (this.host.fetchWebFocusStats) {
      const webRow = root.createDiv({ cls: "ticktick-focus-web-row" });
      const webBtn = webRow.createEl("button", { cls: "ticktick-pomodoro-btn-subtle", text: "دریافت آمار وب TickTick" });
      const webStatus = webRow.createSpan({ cls: "ticktick-focus-web-status" });
      webBtn.addEventListener("click", async () => {
        webBtn.disabled = true;
        try {
          const res = await this.host.fetchWebFocusStats?.();
          if (!res) { webStatus.setText("نشست وب متصل نیست."); return; }
          const todayDur = Number(res?.todayPomoDuration ?? res?.today?.pomoDuration ?? 0);
          const totalDur = Number(res?.totalPomoDuration ?? res?.total?.pomoDuration ?? 0);
          webStatus.setText(totalDur > 0 || todayDur > 0 ? `وب — امروز: ${todayDur} دق | کل: ${totalDur} دق` : "دادهٔ آمار وب دریافت شد.");
        } finally { webBtn.disabled = false; }
      });
    }

    // Recent sessions log
    const listWrap = root.createDiv({ cls: "ticktick-focus-queue-list" });
    listWrap.createDiv({ cls: "ticktick-field-label", text: "آخرین جلسات تمرکز" });
    if (history.length === 0) {
      listWrap.createDiv({ cls: "ticktick-matrix-empty", text: "هنوز جلسه‌ای ثبت نشده است." });
    } else {
      for (const rec of history.slice(0, 15)) {
        const row = listWrap.createDiv({ cls: "ticktick-template-card" });
        const info = row.createDiv({ cls: "ticktick-template-info" });
        info.createDiv({ cls: "ticktick-template-name", text: rec.taskTitle ? cleanTaskTitle(rec.taskTitle) : "تمرکز آزاد" });
        info.createDiv({
          cls: "ticktick-template-meta",
          text: `${rec.durationMinutes} دقیقه · ${rec.mode === "stopwatch" ? "کرونومتر" : "پومودورو"} · ${rec.syncedToWeb ? "✓ TickTick" : "لوکال (سینک بین دستگاه‌ها)"}`
        });
      }
    }
  }

  private renderSettingsTab(root: HTMLElement) {
    const cur = this.service.getState().settings;
    const form = root.createDiv({ cls: "ticktick-quadrant-config-form" });

    const numField = (label: string, value: number, min: number, max: number, onChange: (v: number) => void) => {
      const row = form.createDiv({ cls: "ticktick-focus-setting-row" });
      row.createSpan({ text: label });
      const input = row.createEl("input", { type: "number", value: String(value), attr: { min: String(min), max: String(max) } });
      input.addEventListener("change", () => {
        const parsed = Math.max(min, Math.min(max, Number.parseInt(input.value, 10) || value));
        input.value = String(parsed);
        onChange(parsed);
      });
    };

    numField("مدت تمرکز (دقیقه)", cur.focusMinutes, 5, 120, v => this.service.updateSettings({ focusMinutes: v }));
    numField("استراحت کوتاه (دقیقه)", cur.shortBreakMinutes, 1, 30, v => this.service.updateSettings({ shortBreakMinutes: v }));
    numField("استراحت طولانی (دقیقه)", cur.longBreakMinutes, 5, 60, v => this.service.updateSettings({ longBreakMinutes: v }));
    numField("دوره تا استراحت طولانی", cur.sessionsBeforeLongBreak, 2, 8, v => this.service.updateSettings({ sessionsBeforeLongBreak: v }));

    form.createDiv({ cls: "ticktick-field-label", text: "صدای پس‌زمینه (آفلاین)" });
    const soundRow = form.createDiv({ cls: "ticktick-pomodoro-presets" });
    for (const [id, label] of [
      ["off", "خاموش"],
      ["rain", "🌧️ باران"],
      ["brown", "🌊 نویز قهوه‌ای"],
      ["white", "💨 نویز سفید"],
    ] as Array<[AmbientSoundType, string]>) {
      const btn = soundRow.createEl("button", {
        cls: `ticktick-pomodoro-preset-btn ${(cur.ambientSound ?? "off") === id ? "is-active" : ""}`,
        text: label
      });
      btn.addEventListener("click", () => {
        this.service.setAmbient(id);
        this.render();
      });
    }

    const volRow = form.createDiv({ cls: "ticktick-focus-setting-row" });
    volRow.createSpan({ text: "بلندی صدا" });
    const vol = volRow.createEl("input", {
      type: "range",
      attr: { min: "0", max: "1", step: "0.05", value: String(cur.ambientVolume ?? 0.25) }
    });
    vol.addEventListener("input", () => this.service.setAmbientVolume(Number(vol.value)));
  }

  private updateView() {
    if (this.activeTab !== "timer") return;
    const st = this.service.getState();

    const badge = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-badge");
    if (badge) {
      badge.className = `ticktick-pomodoro-badge is-${st.mode} ${st.isRunning ? "is-running" : ""}`;
      if (st.timerKind === "stopwatch") {
        badge.setText(st.isRunning ? "کرونومتر فعال" : "کرونومتر آماده");
      } else {
        switch (st.mode) {
          case POMODORO_MODES.FOCUS: badge.setText(`تمرکز عمیق (دوره ${st.completedPomodoros + 1})`); break;
          case POMODORO_MODES.SHORT_BREAK: badge.setText("استراحت کوتاه"); break;
          case POMODORO_MODES.LONG_BREAK: badge.setText("استراحت طولانی"); break;
          default: badge.setText("آماده شروع"); break;
        }
      }
    }

    const sessionsEl = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-sessions");
    if (sessionsEl) {
      sessionsEl.empty();
      const targetCycle = st.settings.sessionsBeforeLongBreak || 4;
      const cyclePos = st.completedPomodoros % targetCycle;
      for (let i = 0; i < targetCycle; i++) {
        sessionsEl.createSpan({
          cls: `ticktick-pomodoro-session-dot ${i < cyclePos || (st.completedPomodoros > 0 && cyclePos === 0) ? "is-filled" : ""}`,
        });
      }
      if (st.completedPomodoros > 0) {
        sessionsEl.createSpan({ cls: "ticktick-pomodoro-session-count", text: `(تکمیل: ${st.completedPomodoros})` });
      }
    }

    const timerDisplay = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-timer-display");
    if (timerDisplay) {
      const displaySec = st.timerKind === "stopwatch" ? st.elapsedSeconds : st.remainingSeconds;
      const mins = Math.floor(displaySec / 60);
      const secs = displaySec % 60;
      timerDisplay.setText(`${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`);
    }

    const progBar = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-progress-bar");
    if (progBar) {
      if (st.timerKind === "stopwatch") {
        const pct = ((st.elapsedSeconds % 3600) / 3600) * 100;
        progBar.setCssStyles({ width: `${pct}%` });
      } else if (st.totalSeconds > 0) {
        const pct = Math.max(0, Math.min(100, ((st.totalSeconds - st.remainingSeconds) / st.totalSeconds) * 100));
        progBar.setCssStyles({ width: `${pct}%` });
      }
    }

    const mainBtn = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-btn-main");
    if (mainBtn) {
      if (st.isRunning) mainBtn.setText("⏸ توقف موقت");
      else if (st.timerKind === "pomodoro" && st.remainingSeconds < st.totalSeconds && st.mode !== POMODORO_MODES.IDLE) mainBtn.setText("▶ ادامه");
      else if (st.timerKind === "stopwatch" && st.elapsedSeconds > 0) mainBtn.setText("▶ ادامه");
      else mainBtn.setText("▶ شروع تمرکز");
    }
  }
}
