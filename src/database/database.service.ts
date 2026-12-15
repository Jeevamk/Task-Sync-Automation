import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model } from 'mongoose';
import { OutboxEvent, ProcessedEvent, Project, SyncError, Task, TaskEvent, TeamMember } from './schemas';

/** One place to reach every collection, and to run transactions. */
@Injectable()
export class DatabaseService {
  private readonly logger = new Logger(DatabaseService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel('Project') readonly projects: Model<Project>,
    @InjectModel('TeamMember') readonly teamMembers: Model<TeamMember>,
    @InjectModel('Task') readonly tasks: Model<Task>,
    @InjectModel('TaskEvent') readonly taskEvents: Model<TaskEvent>,
    @InjectModel('ProcessedEvent') readonly processedEvents: Model<ProcessedEvent>,
    @InjectModel('OutboxEvent') readonly outboxEvents: Model<OutboxEvent>,
    @InjectModel('SyncError') readonly syncErrors: Model<SyncError>,
  ) {}

  /** Runs at startup: checks that transactions work and that the unique indexes exist. */
  async prepare(): Promise<void> {
    const hello = await this.connection.db!.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') {
      throw new Error(
        'MongoDB is running standalone, but this app needs transactions. ' +
          'Use a replica set: the one in docker-compose.yml, or MongoDB Atlas (check MONGODB_URI).',
      );
    }
    for (const model of Object.values(this.connection.models)) {
      await model.createCollection();
      await model.createIndexes();
    }
    this.logger.log(`Connected to MongoDB (${this.connection.name})`);
  }

  async ping(): Promise<void> {
    await this.connection.db!.admin().ping();
  }

  /**
   * Run work in a transaction. It may run again after a write conflict, so it must only touch
   * the database, pass `session` to every call, and make those calls one at a time.
   */
  async transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = await this.connection.startSession();
    try {
      return await session.withTransaction(() => work(session));
    } finally {
      await session.endSession();
    }
  }

  async outboxCounts(): Promise<Record<string, number>> {
    const groups = await this.outboxEvents.aggregate<{ _id: string; count: number }>([
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    return Object.fromEntries(groups.map((g) => [g._id, g.count]));
  }
}

/** True when a write failed because this incoming event was already handled. */
export function isDuplicateEvent(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown> } | null;
  return e?.code === 11000 && 'externalId' in (e.keyPattern ?? {});
}
