export * from "../types/ticktick";

import type {
  TickTickTask,
  TickTickProject,
  TickTickHabit,
  CachedHabitCheckin,
  PendingMutation,
  ProjectBoardData
} from "../types/ticktick";

export type DashboardMode = "day" | "week" | "month" | "stats";
export type ControlScreen = "sync" | "notes" | "checklists" | "reports";
export type AuthStatus = "connected" | "needs_auth" | "unknown";

export interface BridgeSettings {
  apiToken: string;
  webSessionToken: string;
  webSessionCookie: string;
  webSessionDeviceId: string;
  timeZone: string;
  dailyNoteFolder: string;
  syncIntervalMinutes: number;
  syncIntervalSeconds: number;
  checkboxImportTag: string;
  scheduledCheckboxProjectId: string;
  showRibbonIcons: boolean;
  plannerFirstWeekday: number;
  plannerShowCompleted: boolean;
  plannerShowHabits: boolean;
  ticktickNotesFolder: string;
  experimentalChecklistReadOnly: boolean;
  boardLastProjectId: string;
  boardCollapsedGroups: string[];
  boardSidebarCollapsed: boolean;
  boardSidebarPreferenceInitialized: boolean;
  boardSmartViewGrouping?: string;
  savedViews: SavedView[];
  experimentalHierarchyWrites: boolean;
  experimentalNoteWriteback?: boolean;
  syncFocusToWeb?: boolean;
  enableDueReminders?: boolean;
  reminderLeadMinutes?: number;
  enableReminderChime?: boolean;
  maxCacheSnapshots?: number;
  maxBackupCount?: number;
  eisenhowerQuadrants?: Partial<Record<"q1" | "q2" | "q3" | "q4", EisenhowerQuadrantConfig>>;
  enabledWorkspaceTabs?: Partial<Record<"board" | "planner" | "matrix" | "timeline" | "review" | "heatmap", boolean>>;
  taskTemplates?: TaskTemplate[];
  focusHistory?: FocusSessionRecord[];
  focusQueue?: string[];
  pomodoroSettings?: PomodoroSettings;
  countdowns?: CountdownItem[];
  stickyNotes?: StickyNoteItem[];
}

export interface PomodoroSettings {
  focusMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  sessionsBeforeLongBreak: number;
  autoStartBreak?: boolean;
  ambientSound?: "off" | "white" | "brown" | "rain";
  ambientVolume?: number;
}

export interface TickTickTagMeta {
  name: string;
  label?: string;
  color?: string;
  parent?: string;
  sortOrder?: number;
}

export interface TickTickProjectGroup {
  id: string;
  name: string;
  sortOrder?: number;
}

export interface TickTickRemoteFilter {
  id: string;
  name: string;
  rule?: string;
  sortOrder?: number;
}

export interface TaskTemplate {
  id: string;
  name: string;
  title: string;
  desc?: string;
  projectId?: string;
  priority?: number;
  tags?: string[];
  repeatFlag?: string | null;
}

export interface FocusSessionRecord {
  id: string;
  taskId?: string;
  taskTitle?: string;
  durationMinutes: number;
  completedAt: string;
  mode?: "pomodoro" | "stopwatch";
  syncedToWeb?: boolean;
}

export interface CountdownItem {
  id: string;
  title: string;
  targetDate: string;
  note?: string;
  color?: string;
}

export interface StickyNoteItem {
  id: string;
  text: string;
  updatedAt: string;
  color?: string;
}

export interface EisenhowerQuadrantConfig {
  title?: string;
  subtitle?: string;
  filterMode?: "default" | "custom";
  filter?: TaskFilterState;
}

export interface TaskFilterState {
  projects: string[];
  tags: string[];
  statuses: number[];
  priorities: number[];
  dateRange: { start?: string; end?: string } | null;
  searchText: string;
  grouping?: string;
  sort?: string;
}

export interface SavedView {
  id: string;
  name: string;
  scope: "all" | "board" | "calendar" | "timeline";
  filter: TaskFilterState;
  grouping?: string;
  sort?: string;
  createdAt: string;
  updatedAt: string;
}

export type BridgeCache = {
  savedAt: string;
  tasks: TickTickTask[];
  projects: TickTickProject[];
  projectBoards: Record<string, ProjectBoardData>;
  habits: TickTickHabit[];
  habitCheckins: Record<string, CachedHabitCheckin[]>;
  tagsMeta?: TickTickTagMeta[];
  projectGroups?: TickTickProjectGroup[];
  remoteFilters?: TickTickRemoteFilter[];
  pending: PendingMutation[];
  conflicts: PendingMutation[];
  rateLimitedUntil: number;
};

export type TaskDraft = {
  id?: string;
  projectId?: string;
  title?: string;
  desc?: string;
  content?: string;
  dueDate?: string | null;
  startDate?: string | null;
  repeatFlag?: string | null;
  timeZone?: string;
  reminders?: string[];
  tags?: string[];
  tagNames?: string[];
  priority?: number;
  projectName?: string;
  reminderTime?: string;
  columnId?: string | null;
  parentId?: string | null;
  [key: string]: unknown;
};
