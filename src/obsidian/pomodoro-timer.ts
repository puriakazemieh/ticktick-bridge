import { App, Modal, Notice, setIcon, TFile } from "obsidian";
import {
  POMODORO_MODES,
  createPomodoroState,
  startFocusSession,
  startBreakSession,
  tickPomodoro,
  pausePomodoro,
  resumePomodoro,
  resetPomodoro,
  skipPomodoro,
  formatPomodoroLogEntry,
  appendPomodoroLogToDailyNoteMarkdown,
  type DEFAULT_POMODORO_SETTINGS
} from "../core/pomodoro-engine.js";
import { cleanTaskTitle } from "./helpers";
import { toDateKey, todayInZone } from "../core/date.js";
import { shiftCalendarDay } from "../core/calendar-range.js";
import type { TickTickTask, FocusSessionRecord } from "./types";

export interface PomodoroHost {
  app: App;
  timeZone: string;
  dailyNoteFolder: string;
  tasks: () => TickTickTask[];
  updateTask: (mutation: Partial<TickTickTask>) => Promise<any>;
  logPomodoroToDailyNote: (session: any) => Promise<boolean>;
  onSessionRecorded?: (record: FocusSessionRecord) => Promise<void> | void;
  getFocusHistory?: () => FocusSessionRecord[];
  fetchWebFocusStats?: () => Promise<any | null>;
  onStateChanged?: (state: any) => void;
}

export interface PomodoroState {
  mode: string;
  activeTask: TickTickTask | null;
  totalSeconds: number;
  remainingSeconds: number;
  isRunning: boolean;
  completedPomodoros: number;
  settings: any;
  history: any[];
}

export class PomodoroTimerService {
  private state: PomodoroState = createPomodoroState() as PomodoroState;
  private timerId: number | null = null;
  private listeners = new Set<(state: any) => void>();

  constructor(private host: PomodoroHost) {}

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

  start(task: TickTickTask | null = null) {
    this.state = startFocusSession(this.state, task as any) as PomodoroState;
    this.ensureTicker();
    this.notify();
  }

  pause() {
    this.state = pausePomodoro(this.state) as PomodoroState;
    this.notify();
  }

  resume() {
    this.state = resumePomodoro(this.state) as PomodoroState;
    this.ensureTicker();
    this.notify();
  }

  reset() {
    this.state = resetPomodoro(this.state) as PomodoroState;
    this.notify();
  }

  skip() {
    this.state = skipPomodoro(this.state) as PomodoroState;
    this.ensureTicker();
    this.notify();
  }

  setPreset(focusMinutes: number, breakMinutes: number) {
    this.state = createPomodoroState({
      ...this.state.settings,
      focusMinutes,
      shortBreakMinutes: breakMinutes
    }) as PomodoroState;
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

      const { state, event, session } = tickPomodoro(this.state, 1);
      this.state = state as PomodoroState;
      this.notify();

      if (event === "focusCompleted" && session) {
        this.handleFocusCompleted(session);
      } else if (event === "breakCompleted") {
        new Notice("زمان استراحت به پایان رسید! آماده جلسه تمرکز بعدی؟ 🍅");
        this.playChime();
      }
    }, 1000);
  }

  private async handleFocusCompleted(session: any) {
    this.playChime();
    new Notice(`جلسه تمرکز ${session.durationMinutes} دقیقه‌ای تکمیل شد! 👏 وقت استراحت است.`);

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

    // 2. Persist session to Focus History stats
    if (this.host.onSessionRecorded) {
      try {
        await this.host.onSessionRecorded({
          id: crypto.randomUUID(),
          taskId: session.task?.id ? String(session.task.id) : undefined,
          taskTitle: session.task?.title ? String(session.task.title) : undefined,
          durationMinutes: Number(session.durationMinutes ?? 25),
          completedAt: String(session.completedAt ?? new Date().toISOString()),
        });
      } catch {
        // non-blocking
      }
    }

    // 3. Auto-log into today's Jalali Daily Note
    try {
      await this.host.logPomodoroToDailyNote(session);
    } catch (err) {
      new Notice("ثبت جلسه تمرکز در یادداشت روزانه با خطا مواجه شد.");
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

      osc.frequency.setValueAtTime(523.25, now); // C5
      osc.frequency.setValueAtTime(659.25, now + 0.15); // E5
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.6);

      osc.start(now);
      osc.stop(now + 0.6);
    } catch {
      // Audio fallback silent
    }
  }

  destroy() {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.listeners.clear();
  }
}

export class PomodoroModal extends Modal {
  private unsubscribe: (() => void) | null = null;

  constructor(app: App, private service: PomodoroTimerService, private host: PomodoroHost) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("ticktick-pomodoro-modal");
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

    // Mode Badge
    root.createDiv({ cls: "ticktick-pomodoro-badge" });

    // Session Progress Dots (WorkPulse inspiration)
    root.createDiv({ cls: "ticktick-pomodoro-sessions" });

    // Countdown Display
    root.createDiv({ cls: "ticktick-pomodoro-timer-display" });

    // Progress Bar Wrap
    const progWrap = root.createDiv({ cls: "ticktick-pomodoro-progress-wrap" });
    progWrap.createDiv({ cls: "ticktick-pomodoro-progress-bar" });

    // Active Task Picker / Info
    const taskCard = root.createDiv({ cls: "ticktick-pomodoro-task-card" });
    taskCard.createDiv({ cls: "ticktick-pomodoro-task-label", text: "تسک در حال تمرکز:" });
    const select = taskCard.createEl("select", { cls: "ticktick-pomodoro-select" });

    const openTasks = this.host.tasks().filter(t => Number(t.status ?? 0) === 0);
    const defaultOpt = select.createEl("option", { text: "تمرکز عمومی (بدون تسک مشخص)", value: "" });

    for (const t of openTasks) {
      const opt = select.createEl("option", { text: cleanTaskTitle(t.title), value: String(t.id) });
      if (String(t.id) === String(this.service.getState().activeTask?.id)) {
        opt.selected = true;
      }
    }

    select.addEventListener("change", () => {
      const chosen = openTasks.find(t => String(t.id) === select.value) ?? null;
      this.service.setTask(chosen);
    });

    // Control Buttons
    const controls = root.createDiv({ cls: "ticktick-pomodoro-controls" });

    const resetBtn = controls.createEl("button", {
      cls: "ticktick-pomodoro-btn-subtle",
      text: "بازنشانی"
    });
    resetBtn.addEventListener("click", () => this.service.reset());

    const mainBtn = controls.createEl("button", {
      cls: "ticktick-pomodoro-btn-main"
    });
    mainBtn.addEventListener("click", () => {
      const st = this.service.getState();
      if (!st.isRunning) {
        if (st.remainingSeconds < st.totalSeconds && st.mode !== POMODORO_MODES.IDLE) {
          this.service.resume();
        } else {
          this.service.start(st.activeTask);
        }
      } else {
        this.service.pause();
      }
    });

    const skipBtn = controls.createEl("button", {
      cls: "ticktick-pomodoro-btn-subtle",
      text: "رد کردن"
    });
    skipBtn.addEventListener("click", () => this.service.skip());

    // Presets
    const presets = root.createDiv({ cls: "ticktick-pomodoro-presets" });
    const p25 = presets.createEl("button", { cls: "ticktick-pomodoro-preset-btn", text: "۲۵ / ۵ استاندارد" });
    p25.addEventListener("click", () => this.service.setPreset(25, 5));

    const p50 = presets.createEl("button", { cls: "ticktick-pomodoro-preset-btn", text: "۵۰ / ۱۰ تمرکز عمیق" });
    p50.addEventListener("click", () => this.service.setPreset(50, 10));

    // Focus Stats Strip (Today & 7-day history)
    if (this.host.getFocusHistory) {
      const history = this.host.getFocusHistory();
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
        if (dKey === todayKey) {
          todaySessions++;
          todayMinutes += mins;
        }
        if (Number.isFinite(ms) && ms >= weekAgoMs) {
          weekSessions++;
          weekMinutes += mins;
        }
      }
      const stats = root.createDiv({ cls: "ticktick-pomodoro-stats-bar" });
      stats.createSpan({ text: `امروز: ${todaySessions} جلسه (${todayMinutes} دقیقه)` });
      stats.createSpan({ text: `·` });
      stats.createSpan({ text: `۷ روز اخیر: ${weekSessions} جلسه (${weekMinutes} دقیقه)` });

      // 7-day mini bar chart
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
            if (!res) {
              webStatus.setText("نشست وب متصل نیست.");
              return;
            }
            const todayDur = Number(res?.todayPomoDuration ?? res?.today?.pomoDuration ?? 0);
            const totalDur = Number(res?.totalPomoDuration ?? res?.total?.pomoDuration ?? 0);
            webStatus.setText(totalDur > 0 || todayDur > 0
              ? `وب — امروز: ${todayDur} دق | کل: ${totalDur} دق`
              : "دادهٔ آمار وب دریافت شد.");
          } finally {
            webBtn.disabled = false;
          }
        });
      }
    }

    this.updateView();
  }

  private updateView() {
    const st = this.service.getState();

    // 1. Badge & Live State
    const badge = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-badge");
    if (badge) {
      badge.className = `ticktick-pomodoro-badge is-${st.mode} ${st.isRunning ? "is-running" : ""}`;
      switch (st.mode) {
        case POMODORO_MODES.FOCUS:
          badge.setText(`تمرکز عمیق (دوره ${st.completedPomodoros + 1})`);
          break;
        case POMODORO_MODES.SHORT_BREAK:
          badge.setText("استراحت کوتاه");
          break;
        case POMODORO_MODES.LONG_BREAK:
          badge.setText("استراحت طولانی");
          break;
        default:
          badge.setText("آماده شروع");
          break;
      }
    }

    // Session Progress Dots
    const sessionsEl = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-sessions");
    if (sessionsEl) {
      sessionsEl.empty();
      const cyclePos = st.completedPomodoros % 4;
      for (let i = 0; i < 4; i++) {
        sessionsEl.createSpan({
          cls: `ticktick-pomodoro-session-dot ${i < cyclePos || (st.completedPomodoros > 0 && cyclePos === 0) ? "is-filled" : ""}`,
          attr: { title: `دوره ${i + 1} از ۴` }
        });
      }
      if (st.completedPomodoros > 0) {
        sessionsEl.createSpan({ cls: "ticktick-pomodoro-session-count", text: `(تکمیل: ${st.completedPomodoros})` });
      }
    }

    // 2. Countdown Display
    const timerDisplay = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-timer-display");
    if (timerDisplay) {
      const mins = Math.floor(st.remainingSeconds / 60);
      const secs = st.remainingSeconds % 60;
      timerDisplay.setText(`${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`);
    }

    // 3. Progress Bar
    const progBar = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-progress-bar");
    if (progBar && st.totalSeconds > 0) {
      const pct = Math.max(0, Math.min(100, ((st.totalSeconds - st.remainingSeconds) / st.totalSeconds) * 100));
      progBar.style.width = `${pct}%`;
    }

    // 4. Main Button
    const mainBtn = this.contentEl.querySelector<HTMLElement>(".ticktick-pomodoro-btn-main");
    if (mainBtn) {
      if (st.isRunning) {
        mainBtn.setText("⏸ توقف موقت");
      } else if (st.remainingSeconds < st.totalSeconds && st.mode !== POMODORO_MODES.IDLE) {
        mainBtn.setText("▶ ادامه");
      } else {
        mainBtn.setText("▶ شروع تمرکز");
      }
    }
  }
}
