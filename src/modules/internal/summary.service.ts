import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { Project, Task, TaskStatus } from '../../database/schemas';
import { STATUS_LABEL } from '../tasks/task-status';

export interface SummaryTask {
  key: string;
  title: string;
  status: string;
  assignee: string | null;
  dueDate: string | null;
  daysInStatus: number;
}

export interface ProjectSummary {
  project: string;
  slackChannelId: string;
  /** Today in the project's time zone, YYYY-MM-DD */
  date: string;
  counts: Record<string, number>;
  completedToday: SummaryTask[];
  /** In the same status for at least settings.stuckDays */
  stuck: SummaryTask[];
  overdue: SummaryTask[];
  /** Ready-made report, used when the AI is not available */
  fallbackText: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN: TaskStatus[] = ['TODO', 'ASSIGNED', 'IN_PROGRESS', 'READY_FOR_TESTING'];

/** Facts for the daily summary. The numbers are worked out here; the AI only puts them into words. */
@Injectable()
export class SummaryService {
  constructor(private readonly db: DatabaseService) {}

  async daily(now = new Date()): Promise<ProjectSummary[]> {
    const projects = await this.db.projects.find({ active: true }).lean();
    return Promise.all(projects.map((p) => this.forProject(p, now)));
  }

  private async forProject(project: Project, now: Date): Promise<ProjectSummary> {
    const settings = project.settings as { timeZone?: string; stuckDays?: Partial<Record<TaskStatus, number>> };
    const timeZone = settings.timeZone ?? 'Asia/Kolkata';
    const dayOf = (d: Date) => d.toLocaleDateString('en-CA', { timeZone }); // YYYY-MM-DD
    const today = dayOf(now);

    const [tasks, team] = await Promise.all([
      this.db.tasks.find({ projectId: project._id, status: { $ne: 'ARCHIVED' } }).sort({ taskKey: 1 }).lean(),
      this.db.teamMembers.find().lean(),
    ]);
    const since = await this.statusSince(tasks);
    const names = new Map(team.map((m) => [m._id, m.name]));
    const daysInStatus = (t: Task) => Math.floor((now.getTime() - since.get(t._id)!.getTime()) / DAY_MS);
    const brief = (t: Task): SummaryTask => ({
      key: t.taskKey,
      title: t.title,
      status: STATUS_LABEL[t.status],
      assignee: t.assigneeId ? (names.get(t.assigneeId) ?? null) : null,
      dueDate: t.dueDate?.toISOString().slice(0, 10) ?? null,
      daysInStatus: daysInStatus(t),
    });

    const open = tasks.filter((t) => OPEN.includes(t.status));
    const counts = Object.fromEntries(
      [...OPEN, 'COMPLETED' as const].map((s) => [STATUS_LABEL[s], tasks.filter((t) => t.status === s).length]),
    );
    const completedToday = tasks
      .filter((t) => t.status === 'COMPLETED' && t.completedAt && dayOf(t.completedAt) === today)
      .map(brief);
    const stuck = open
      .filter((t) => {
        const limit = settings.stuckDays?.[t.status];
        return limit !== undefined && daysInStatus(t) >= limit;
      })
      .map(brief);
    const overdue = open.filter((t) => t.dueDate && t.dueDate.toISOString().slice(0, 10) < today).map(brief);

    const facts = { project: project.name, date: today, counts, completedToday, stuck, overdue };
    return { ...facts, slackChannelId: project.slackChannelId, fallbackText: this.plainText(facts) };
  }

  /** When each task entered its current status, from the history. */
  private async statusSince(tasks: Task[]): Promise<Map<string, Date>> {
    const events = await this.db.taskEvents
      .find({ taskId: { $in: tasks.map((t) => t._id) }, $or: [{ field: 'status' }, { type: 'ASSIGNED' }] })
      .sort({ createdAt: 1 })
      .lean();
    const status = new Map(tasks.map((t) => [t._id, t.status]));
    const since = new Map(tasks.map((t) => [t._id, t.updatedAt]));
    for (const e of events) {
      // Assigning a "To Do" task also moves it to Assigned, without a separate status event.
      const entered = e.field === 'status' ? e.newValue : 'ASSIGNED';
      if (entered === status.get(e.taskId)) since.set(e.taskId, e.createdAt);
    }
    return since;
  }

  private plainText(s: Pick<ProjectSummary, 'counts' | 'completedToday' | 'stuck' | 'overdue'>): string {
    const list = (title: string, tasks: SummaryTask[], detail: (t: SummaryTask) => string) =>
      tasks.length
        ? [`*${title}*`, ...tasks.map((t) => `• ${t.key} ${t.title} (${t.assignee ?? 'unassigned'}): ${detail(t)}`)]
        : [];
    return [
      Object.entries(s.counts)
        .map(([label, n]) => `${label}: ${n}`)
        .join(' | '),
      ...list('Completed today', s.completedToday, () => 'done'),
      ...list('Stuck', s.stuck, (t) => `${t.daysInStatus} days in ${t.status}`),
      ...list('Overdue', s.overdue, (t) => `was due ${t.dueDate}`),
    ].join('\n');
  }
}
