import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'crypto';
import { ClientSession } from 'mongoose';
import { DatabaseService } from '../../database/database.service';
import { runInBackground } from '../../common/background';

const MAX_ATTEMPTS = 8;
const CLAIM_LEASE_MS = 60_000;

export interface FlushResult {
  sent: number;
  retried: number;
  failed: number;
}

/**
 * Outbox pattern: the event is saved in the SAME transaction as the task change,
 * then sent to n8n (WF1) and retried until it succeeds.
 * Sent: right after each change (waitUntil), by Vercel Cron, and locally by a timer.
 */
@Injectable()
export class OutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxService.name);
  private timer?: NodeJS.Timeout;
  private flushing = false;
  private flushAgain = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const every = this.config.get<number>('OUTBOX_POLL_MS', 0);
    if (every > 0 && !process.env.VERCEL) {
      this.timer = setInterval(() => void this.flushPending(), every);
      this.timer.unref();
      this.logger.log(`Local outbox polling every ${every} ms`);
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Save an event inside the caller's transaction. */
  async enqueue(session: ClientSession, type: string, payload: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    // Through JSON: drops undefined values, which MongoDB would store as null.
    const json = JSON.parse(JSON.stringify({ eventId: id, type, ...payload })) as Record<string, unknown>;
    await this.db.outboxEvents.create([{ _id: id, type, payload: json }], { session });
    return id;
  }

  /** Send pending events soon, without delaying the HTTP response. */
  flushSoon(): void {
    runInBackground('outbox flush', () => this.flushPending());
  }

  /** Send every pending event that is due. */
  async flushPending(limit = 25): Promise<FlushResult> {
    const result: FlushResult = { sent: 0, retried: 0, failed: 0 };
    if (this.flushing) {
      this.flushAgain = true; // already running: run once more when done
      return result;
    }
    this.flushing = true;
    try {
      const due = await this.db.outboxEvents
        .find({ status: 'PENDING', nextAttemptAt: { $lte: new Date() } })
        .sort({ createdAt: 1 })
        .limit(limit)
        .lean();

      for (const event of due) {
        // Claim the row so another server instance does not send it at the same time.
        const claimed = await this.db.outboxEvents.updateOne(
          { _id: event._id, status: 'PENDING', attempts: event.attempts },
          { $inc: { attempts: 1 }, $set: { nextAttemptAt: new Date(Date.now() + CLAIM_LEASE_MS) } },
        );
        if (claimed.modifiedCount === 0) continue;

        const attempt = event.attempts + 1;
        try {
          await this.send(await this.withLatestThread(event.payload));
          await this.db.outboxEvents.updateOne(
            { _id: event._id },
            { $set: { status: 'SENT', sentAt: new Date(), lastError: null } },
          );
          result.sent++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (attempt >= MAX_ATTEMPTS) {
            await this.db.transaction(async (session) => {
              await this.db.outboxEvents.updateOne(
                { _id: event._id },
                { $set: { status: 'FAILED', lastError: message } },
                { session },
              );
              await this.db.syncErrors.create(
                [
                  {
                    step: 'n8n.deliver',
                    error: message,
                    payload: event.payload,
                    projectId: (event.payload as { project?: { id?: string } }).project?.id ?? null,
                    taskId: (event.payload as { task?: { id?: string } }).task?.id ?? null,
                  },
                ],
                { session },
              );
            });
            this.logger.error(`Event ${event._id} (${event.type}) failed permanently: ${message}`);
            result.failed++;
          } else {
            const delay = Math.min(5_000 * 2 ** (attempt - 1), 30 * 60_000);
            await this.db.outboxEvents.updateOne(
              { _id: event._id },
              { $set: { lastError: message, nextAttemptAt: new Date(Date.now() + delay) } },
            );
            this.logger.warn(`Event ${event._id} attempt ${attempt} failed, retry in ${delay / 1000}s: ${message}`);
            result.retried++;
          }
        }
      }
    } finally {
      this.flushing = false;
    }
    if (this.flushAgain) {
      this.flushAgain = false;
      const more = await this.flushPending(limit);
      result.sent += more.sent;
      result.retried += more.retried;
      result.failed += more.failed;
    }
    if (result.sent || result.retried || result.failed) {
      this.logger.log(`Outbox: sent ${result.sent}, retry ${result.retried}, failed ${result.failed}`);
    }
    return result;
  }

  /**
   * The Slack thread is created by n8n after the first event. Fill in the task's current
   * thread at send time, so a quick second event replies in the thread instead of starting a new one.
   */
  private async withLatestThread(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const task = payload.task as { id?: string; slackThreadTs?: string | null } | undefined;
    if (!task?.id || task.slackThreadTs) return payload;
    const current = await this.db.tasks.findById(task.id, { slackThreadTs: 1 }).lean();
    return current?.slackThreadTs ? { ...payload, task: { ...task, slackThreadTs: current.slackThreadTs } } : payload;
  }

  /** POST one event to n8n WF1, signed with HMAC-SHA256 over the exact body. */
  private async send(payload: Record<string, unknown>): Promise<void> {
    const url = this.config.getOrThrow<string>('N8N_EVENT_WEBHOOK_URL');
    const secret = this.config.getOrThrow<string>('N8N_EVENT_SIGNING_SECRET');
    const body = JSON.stringify(payload);
    const signature = createHmac('sha256', secret).update(body).digest('hex');

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': `sha256=${signature}`,
        'X-Event-Id': String(payload.eventId ?? ''),
      },
      body,
      // WF1 answers when it has finished (Sheets + Slack), so allow time for it.
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300);
      throw new Error(`n8n responded ${res.status}: ${text}`);
    }
  }
}