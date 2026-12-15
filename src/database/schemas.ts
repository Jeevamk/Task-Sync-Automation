import { randomUUID } from 'crypto';
import { Schema } from 'mongoose';

// Task Sync Automation - MongoDB collections.
// IDs are UUID strings: they appear in API URLs and in the events sent to n8n.

export const ROLES = ['DEV', 'QA', 'COORDINATOR'] as const;
export type Role = (typeof ROLES)[number];

export const TASK_STATUSES = ['TODO', 'ASSIGNED', 'IN_PROGRESS', 'READY_FOR_TESTING', 'COMPLETED', 'ARCHIVED'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_EVENT_TYPES = [
  'CREATED',
  'ASSIGNED',
  'UNASSIGNED',
  'STATUS_CHANGED',
  'NOTE_ADDED',
  'BLOCKED',
  'UNBLOCKED',
  'QA_PASSED',
  'QA_FAILED',
  'DUE_CHANGED',
  'TITLE_CHANGED',
  'DESCRIPTION_CHANGED',
  'ARCHIVED',
] as const;
export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

export const EVENT_SOURCES = ['TRELLO', 'SHEET', 'SLACK', 'SYSTEM'] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

export const OUTBOX_STATUSES = ['PENDING', 'SENT', 'FAILED'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export interface Project {
  _id: string;
  name: string;
  trelloBoardId: string;
  trelloWebhookId: string | null;
  /** Trello list ID -> TaskStatus, e.g. { "64a1...": "IN_PROGRESS" } */
  listMap: Record<string, TaskStatus>;
  sheetId: string;
  slackChannelId: string;
  coordinatorId: string | null;
  /** Stuck limits, summary time, time zone, AI summary on/off */
  settings: Record<string, unknown>;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TeamMember {
  _id: string;
  name: string;
  email: string;
  trelloMemberId: string | null;
  slackUserId: string | null;
  role: Role;
  active: boolean;
}

export interface Task {
  _id: string;
  projectId: string;
  taskKey: string;
  trelloCardId: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  assigneeId: string | null;
  progressNotes: string | null;
  blocker: string | null;
  /** Date only: always midnight UTC */
  dueDate: Date | null;
  priority: string | null;
  labels: string[];
  pickedUpAt: Date | null;
  startedAt: Date | null;
  readyForTestingAt: Date | null;
  completedAt: Date | null;
  reopenCount: number;
  sheetRow: number | null;
  slackThreadTs: string | null;
  /** Increases on every change */
  version: number;
  updatedAt: Date;
}

export interface TaskEvent {
  _id: string;
  taskId: string;
  type: TaskEventType;
  field: string | null;
  oldValue: string | null;
  newValue: string | null;
  actorId: string | null;
  source: EventSource;
  reason: string | null;
  /** True when a change made directly in Trello broke a rule */
  violation: boolean;
  createdAt: Date;
}

/** Duplicate check: one document per incoming event already handled */
export interface ProcessedEvent {
  source: EventSource;
  externalId: string;
  processedAt: Date;
}

/** Events waiting to be sent to n8n (outbox pattern) */
export interface OutboxEvent {
  _id: string;
  type: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: Date;
  sentAt: Date | null;
  lastError: string | null;
  createdAt: Date;
}

export interface SyncError {
  _id: string;
  projectId: string | null;
  taskId: string | null;
  step: string;
  error: string;
  payload: unknown;
  resolved: boolean;
  createdAt: Date;
}

const uuid = { type: String, default: () => randomUUID() };
const text = { type: String, default: null };
const date = { type: Date, default: null };
const now = { type: Date, default: () => new Date() };

const projectSchema = new Schema<Project>(
  {
    _id: uuid,
    name: { type: String, required: true },
    trelloBoardId: { type: String, required: true, unique: true },
    trelloWebhookId: text,
    listMap: { type: Schema.Types.Mixed, default: () => ({}) },
    sheetId: { type: String, required: true },
    slackChannelId: { type: String, required: true },
    coordinatorId: text,
    settings: { type: Schema.Types.Mixed, default: () => ({}) },
    active: { type: Boolean, default: true },
  },
  { collection: 'projects', timestamps: true, minimize: false, versionKey: false },
);

const teamMemberSchema = new Schema<TeamMember>(
  {
    _id: uuid,
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    trelloMemberId: text,
    slackUserId: text,
    role: { type: String, enum: ROLES, default: 'DEV' },
    active: { type: Boolean, default: true },
  },
  { collection: 'team_members', versionKey: false },
);
// Unique only when set: several members may have no Trello or Slack ID.
teamMemberSchema.index(
  { trelloMemberId: 1 },
  { unique: true, partialFilterExpression: { trelloMemberId: { $type: 'string' } } },
);
teamMemberSchema.index(
  { slackUserId: 1 },
  { unique: true, partialFilterExpression: { slackUserId: { $type: 'string' } } },
);

const taskSchema = new Schema<Task>(
  {
    _id: uuid,
    projectId: { type: String, required: true },
    taskKey: { type: String, required: true },
    trelloCardId: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    description: text,
    status: { type: String, enum: TASK_STATUSES, default: 'TODO' },
    assigneeId: text,
    progressNotes: text,
    blocker: text,
    dueDate: date,
    priority: text,
    labels: { type: [String], default: () => [] },
    pickedUpAt: date,
    startedAt: date,
    readyForTestingAt: date,
    completedAt: date,
    reopenCount: { type: Number, default: 0 },
    sheetRow: { type: Number, default: null },
    slackThreadTs: text,
    version: { type: Number, default: 1 },
  },
  { collection: 'tasks', timestamps: { createdAt: false, updatedAt: true }, versionKey: false },
);
taskSchema.index({ projectId: 1, taskKey: 1 }, { unique: true });
taskSchema.index({ projectId: 1, status: 1 });

const taskEventSchema = new Schema<TaskEvent>(
  {
    _id: uuid,
    taskId: { type: String, required: true },
    type: { type: String, enum: TASK_EVENT_TYPES, required: true },
    field: text,
    oldValue: text,
    newValue: text,
    actorId: text,
    source: { type: String, enum: EVENT_SOURCES, required: true },
    reason: text,
    violation: { type: Boolean, default: false },
    createdAt: now,
  },
  { collection: 'task_events', versionKey: false },
);
taskEventSchema.index({ taskId: 1, createdAt: 1 });

const processedEventSchema = new Schema<ProcessedEvent>(
  {
    source: { type: String, enum: EVENT_SOURCES, required: true },
    externalId: { type: String, required: true },
    processedAt: now,
  },
  { collection: 'processed_events', versionKey: false },
);
processedEventSchema.index({ source: 1, externalId: 1 }, { unique: true });

const outboxEventSchema = new Schema<OutboxEvent>(
  {
    _id: uuid,
    type: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    status: { type: String, enum: OUTBOX_STATUSES, default: 'PENDING' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: now,
    sentAt: date,
    lastError: text,
    createdAt: now,
  },
  { collection: 'outbox_events', minimize: false, versionKey: false },
);
outboxEventSchema.index({ status: 1, nextAttemptAt: 1 });

const syncErrorSchema = new Schema<SyncError>(
  {
    _id: uuid,
    projectId: text,
    taskId: text,
    step: { type: String, required: true },
    error: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: null },
    resolved: { type: Boolean, default: false },
    createdAt: now,
  },
  { collection: 'sync_errors', minimize: false, versionKey: false },
);
syncErrorSchema.index({ resolved: 1, createdAt: 1 });

/** Every model, by the name used with @InjectModel(). */
export const MODELS = [
  { name: 'Project', schema: projectSchema },
  { name: 'TeamMember', schema: teamMemberSchema },
  { name: 'Task', schema: taskSchema },
  { name: 'TaskEvent', schema: taskEventSchema },
  { name: 'ProcessedEvent', schema: processedEventSchema },
  { name: 'OutboxEvent', schema: outboxEventSchema },
  { name: 'SyncError', schema: syncErrorSchema },
];
