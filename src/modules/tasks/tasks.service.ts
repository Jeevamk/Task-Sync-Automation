import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ClientSession } from "mongoose";
import {
  DatabaseService,
  isDuplicateEvent,
} from "../../database/database.service";
import {
  EventSource,
  Project,
  Task,
  TaskEventType,
  TaskStatus,
  TeamMember,
} from "../../database/schemas";
import { OutboxService } from "../outbox/outbox.service";
import { STATUS_LABEL, isBackward, isMoveAllowed } from "./task-status";

type TaskWithAssignee = Task & { assignee: TeamMember | null };

/** Card details, used when the task does not exist yet. */
export interface CardSnapshot {
  name: string;
  description?: string;
  idList: string;
  idShort: number;
  url: string;
  due?: string | null;
  idMembers?: string[];
  labels?: string[];
}

export type TaskChange =
  | { kind: "created" }
  | { kind: "moved"; toListId: string }
  | { kind: "assigned"; memberTrelloId: string; memberName?: string }
  | { kind: "unassigned"; memberTrelloId: string }
  | { kind: "renamed"; title: string }
  | { kind: "description"; text: string }
  | { kind: "due"; due: string | null }
  | { kind: "archived" }
  | { kind: "comment"; text: string };

export interface ChangeInput {
  projectId: string;
  trelloCardId: string;
  source: EventSource;
  /** Unique ID of the incoming event (e.g. Trello action ID), used to skip duplicates. */
  externalId: string;
  actorTrelloId?: string;
  actorName?: string;
  occurredAt: Date;
  card?: CardSnapshot;
  change: TaskChange;
}

export interface ChangeResult {
  outcome: "applied" | "duplicate" | "no-change" | "ignored";
  taskId?: string;
  eventType?: string;
  /** Follow-up after the transaction: move the card to this list (e.g. "Assigned"). */
  moveCardToListId?: string;
  reason?: string;
}

/** Keep only the date part (midnight UTC). */
function toDateOnly(value: string | null | undefined): Date | null {
  return value
    ? new Date(`${new Date(value).toISOString().slice(0, 10)}T00:00:00.000Z`)
    : null;
}

@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly outbox: OutboxService,
    private readonly config: ConfigService,
  ) {}

  /** The single place where a task changes. */
  async applyChange(input: ChangeInput): Promise<ChangeResult> {
    try {
      return await this.db.transaction((session) =>
        this.applyInTx(session, input),
      );
    } catch (err) {
      if (isDuplicateEvent(err)) {
        return {
          outcome: "duplicate",
          reason: `event ${input.externalId} already processed`,
        };
      }
      throw err;
    }
  }

  private async applyInTx(
    session: ClientSession,
    input: ChangeInput,
  ): Promise<ChangeResult> {
    // 1. Duplicate check: the same event a second time fails on the unique key.
    await this.db.processedEvents.create(
      [{ source: input.source, externalId: input.externalId }],
      { session },
    );

    const project = await this.db.projects
      .findById(input.projectId)
      .session(session)
      .orFail()
      .lean();
    const listMap = (project.listMap ?? {}) as Record<string, TaskStatus>;
    const actor = input.actorTrelloId
      ? await this.findMember(session, input.actorTrelloId)
      : null;

    // 2. Find the task, or create it if the card is new to us.
    const existing = await this.db.tasks
      .findOne({ trelloCardId: input.trelloCardId })
      .session(session)
      .lean();

    if (!existing) {
      if (!input.card)
        return {
          outcome: "ignored",
          reason: "unknown card and no card details",
        };
      const task = await this.createTask(session, project, listMap, input);
      await this.db.taskEvents.create(
        [
          {
            taskId: task._id,
            type: "CREATED",
            field: "status",
            newValue: task.status,
            actorId: actor?._id ?? null,
            source: input.source,
            createdAt: input.occurredAt,
          },
        ],
        { session },
      );
      await this.enqueueEvent(session, "task.created", project, task, {
        field: "status",
        from: null,
        to: task.status,
        source: input.source,
        actor: actor?.name ?? input.actorName ?? null,
      });
      return { outcome: "applied", taskId: task._id, eventType: "task.created" };
    }

    const task = await this.withAssignee(session, existing);

    if (input.change.kind === "created") {
      return {
        outcome: "no-change",
        taskId: task._id,
        reason: "task already exists",
      };
    }

    // 3. Work out what changes.
    const now = input.occurredAt;
    const data: Partial<Task> = {};
    let eventType: TaskEventType;
    let outboxType: string;
    let field: string;
    let oldValue: string | null = null;
    let newValue: string | null = null;
    let violation = false;
    let moveCardToListId: string | undefined;
    let reason: string | null = null;

    switch (input.change.kind) {
      case "moved": {
        const to = listMap[input.change.toListId];
        if (!to)
          return {
            outcome: "ignored",
            taskId: task._id,
            reason: "list is not mapped to a status",
          };
        if (to === task.status)
          return { outcome: "no-change", taskId: task._id };

        const from = task.status;
        violation = !isMoveAllowed(
          from,
          to,
          actor
            ? { role: actor.role, isAssignee: actor._id === task.assigneeId }
            : null,
        );
        Object.assign(data, this.timestampsFor(task, from, to, now));
        data.status = to;

        // Moved to In Progress with nobody assigned: the person who moved it takes it.
        if (to === "IN_PROGRESS" && !task.assigneeId && actor) {
          data.assigneeId = actor._id;
          data.pickedUpAt = task.pickedUpAt ?? now;
        }
        eventType = "STATUS_CHANGED";
        outboxType = "task.status_changed";
        field = "status";
        oldValue = from;
        newValue = to;
        if (isBackward(from, to)) reason = "reopened";
        break;
      }

      case "assigned": {
        const member = await this.findMember(
          session,
          input.change.memberTrelloId,
        );
        if (!member)
          this.logger.warn(
            `Trello member ${input.change.memberTrelloId} is not in team_members`,
          );
        if (member && member._id === task.assigneeId)
          return { outcome: "no-change", taskId: task._id };
        data.assigneeId = member?._id ?? task.assigneeId;
        data.pickedUpAt = task.pickedUpAt ?? now;

        // Taking a task in To Do moves it to Assigned, if the board has that list.
        if (task.status === "TODO") {
          const assignedListId = Object.entries(listMap).find(
            ([, s]) => s === "ASSIGNED",
          )?.[0];
          if (assignedListId) {
            data.status = "ASSIGNED";
            moveCardToListId = assignedListId;
          }
        }
        eventType = "ASSIGNED";
        outboxType = "task.assigned";
        field = "assignee";
        oldValue = task.assignee?.name ?? null;
        newValue =
          member?.name ??
          input.change.memberName ??
          input.change.memberTrelloId;
        break;
      }

      case "unassigned": {
        const member = await this.findMember(
          session,
          input.change.memberTrelloId,
        );
        if (!member || member._id !== task.assigneeId)
          return { outcome: "no-change", taskId: task._id };
        data.assigneeId = null;
        eventType = "UNASSIGNED";
        outboxType = "task.unassigned";
        field = "assignee";
        oldValue = member.name;
        break;
      }

      case "renamed": {
        if (input.change.title === task.title)
          return { outcome: "no-change", taskId: task._id };
        data.title = input.change.title;
        eventType = "TITLE_CHANGED";
        outboxType = "task.updated";
        field = "title";
        oldValue = task.title;
        newValue = input.change.title;
        break;
      }

      case "description": {
        const text = input.change.text.trim();
        if (text === (task.description ?? ""))
          return { outcome: "no-change", taskId: task._id };
        data.description = text || null;
        eventType = "DESCRIPTION_CHANGED";
        outboxType = "task.updated";
        field = "description";
        oldValue = task.description;
        newValue = text || null;
        break;
      }

      case "due": {
        const due = toDateOnly(input.change.due);
        data.dueDate = due;
        eventType = "DUE_CHANGED";
        outboxType = "task.updated";
        field = "dueDate";
        oldValue = task.dueDate?.toISOString().slice(0, 10) ?? null;
        newValue = due?.toISOString().slice(0, 10) ?? null;
        break;
      }

      case "archived": {
        if (task.status === "ARCHIVED")
          return { outcome: "no-change", taskId: task._id };
        data.status = "ARCHIVED";
        eventType = "ARCHIVED";
        outboxType = "task.archived";
        field = "status";
        oldValue = task.status;
        newValue = "ARCHIVED";
        break;
      }

      case "comment": {
        data.progressNotes = input.change.text;
        eventType = "NOTE_ADDED";
        outboxType = "task.note_added";
        field = "progressNotes";
        oldValue = task.progressNotes;
        newValue = input.change.text;
        break;
      }
    }

    // 4. Save the task (version +1), the history row and the event for n8n.
    const saved = await this.db.tasks
      .findByIdAndUpdate(
        task._id,
        { $set: data, $inc: { version: 1 } },
        { new: true, session },
      )
      .orFail()
      .lean();
    const updated = await this.withAssignee(session, saved);

    await this.db.taskEvents.create(
      [
        {
          taskId: task._id,
          type: eventType,
          field,
          oldValue,
          newValue,
          actorId: actor?._id ?? null,
          source: input.source,
          reason,
          violation,
          createdAt: input.occurredAt,
        },
      ],
      { session },
    );

    await this.enqueueEvent(session, outboxType, project, updated, {
      field,
      from: oldValue,
      to: newValue,
      source: input.source,
      actor: actor?.name ?? input.actorName ?? null,
      reason,
      violation,
    });

    if (violation) {
      this.logger.warn(
        `Rule broken in Trello on ${updated.taskKey}: ${oldValue} -> ${newValue} by ${actor?.name ?? input.actorName ?? "unknown"}`,
      );
    }
    return {
      outcome: "applied",
      taskId: task._id,
      eventType: outboxType,
      moveCardToListId,
    };
  }

  private findMember(
    session: ClientSession,
    trelloMemberId: string,
  ): Promise<TeamMember | null> {
    return this.db.teamMembers
      .findOne({ trelloMemberId })
      .session(session)
      .lean()
      .exec();
  }

  private async withAssignee(
    session: ClientSession,
    task: Task,
  ): Promise<TaskWithAssignee> {
    const assignee = task.assigneeId
      ? await this.db.teamMembers
          .findById(task.assigneeId)
          .session(session)
          .lean()
      : null;
    return { ...task, assignee };
  }

  private async createTask(
    session: ClientSession,
    project: Project,
    listMap: Record<string, TaskStatus>,
    input: ChangeInput,
  ): Promise<TaskWithAssignee> {
    const card = input.card!;
    const status = listMap[card.idList] ?? "TODO";
    let assigneeId: string | null = null;
    for (const trelloId of card.idMembers ?? []) {
      const m = await this.findMember(session, trelloId);
      if (m) {
        assigneeId = m._id;
        break;
      }
    }
    const now = input.occurredAt;
    const fields: Partial<Task> = {
      projectId: project._id,
      taskKey: `TASK-${card.idShort}`,
      trelloCardId: input.trelloCardId,
      title: card.name,
      description: card.description?.trim() || null,
      status,
      assigneeId,
      dueDate: toDateOnly(card.due),
      labels: card.labels ?? [],
      pickedUpAt: assigneeId ? now : null,
      startedAt: ["IN_PROGRESS", "READY_FOR_TESTING", "COMPLETED"].includes(
        status,
      )
        ? now
        : null,
      readyForTestingAt: ["READY_FOR_TESTING", "COMPLETED"].includes(status)
        ? now
        : null,
      completedAt: status === "COMPLETED" ? now : null,
    };
    const [created] = await this.db.tasks.create([fields], { session });
    return this.withAssignee(session, created.toObject());
  }

  /** Timestamp columns that change when a task moves. */
  private timestampsFor(
    task: Task,
    from: TaskStatus,
    to: TaskStatus,
    now: Date,
  ): Partial<Task> {
    const data: Partial<Task> = {};
    if (to === "ASSIGNED" && !task.pickedUpAt) data.pickedUpAt = now;
    if (to === "IN_PROGRESS" && !task.startedAt) data.startedAt = now;
    if (to === "READY_FOR_TESTING") data.readyForTestingAt = now;
    if (to === "COMPLETED") data.completedAt = now;
    if (isBackward(from, to)) {
      data.reopenCount = task.reopenCount + 1;
      if (from === "COMPLETED") data.completedAt = null;
    }
    return data;
  }

  /** Build the event n8n receives. */
  private async enqueueEvent(
    session: ClientSession,
    type: string,
    project: Project,
    task: TaskWithAssignee,
    change: {
      field: string;
      from: string | null;
      to: string | null;
      source: EventSource;
      actor: string | null;
      reason?: string | null;
      violation?: boolean;
    },
  ): Promise<void> {
    const base = this.config
      .getOrThrow<string>("PUBLIC_BASE_URL")
      .replace(/\/$/, "");
    const label = (v: string | null) =>
      v && v in STATUS_LABEL ? STATUS_LABEL[v as TaskStatus] : v;
    const iso = (d: Date | null) => (d ? d.toISOString() : null);

    await this.outbox.enqueue(session, type, {
      occurredAt: new Date().toISOString(),
      project: {
        id: project._id,
        name: project.name,
        sheetId: project.sheetId,
        slackChannelId: project.slackChannelId,
      },
      task: {
        id: task._id,
        key: task.taskKey,
        title: task.title,
        description: task.description,
        status: task.status,
        statusLabel: STATUS_LABEL[task.status],
        assignee: task.assignee
          ? { name: task.assignee.name, slackUserId: task.assignee.slackUserId }
          : null,
        labels: task.labels,
        dueDate: task.dueDate ? task.dueDate.toISOString().slice(0, 10) : null,
        pickedUpAt: iso(task.pickedUpAt),
        startedAt: iso(task.startedAt),
        readyForTestingAt: iso(task.readyForTestingAt),
        completedAt: iso(task.completedAt),
        reopenCount: task.reopenCount,
        progressNotes: task.progressNotes,
        trelloCardId: task.trelloCardId,
        trelloUrl: `https://trello.com/c/${task.trelloCardId}`,
        slackThreadTs: task.slackThreadTs,
        version: task.version,
      },
      change: {
        ...change,
        fromLabel: change.field === "status" ? label(change.from) : change.from,
        toLabel: change.field === "status" ? label(change.to) : change.to,
      },
      callback: { deliveryUrl: `${base}/internal/tasks/${task._id}/delivery` },
    });
  }
}
