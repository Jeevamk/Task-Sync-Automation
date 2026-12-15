import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { InternalApiKeyGuard } from '../../common/guards/internal-api-key.guard';
import { DatabaseService } from '../../database/database.service';
import { FlushResult, OutboxService } from '../outbox/outbox.service';
import { TasksService } from '../tasks/tasks.service';
import { TrelloClient } from '../trello/trello.client';
import { ProjectSummary, SummaryService } from './summary.service';

/** For n8n, Vercel Cron and the setup script only (X-Api-Key or Bearer CRON_SECRET). */
@Controller('internal')
@UseGuards(InternalApiKeyGuard)
export class InternalController {
  constructor(
    private readonly db: DatabaseService,
    private readonly outbox: OutboxService,
    private readonly tasks: TasksService,
    private readonly trello: TrelloClient,
    private readonly summary: SummaryService,
  ) {}

  /** Import every open card of the project's board. Safe to run again: known cards are skipped. */
  @Post('projects/:id/import')
  async importProject(@Param('id', new ParseUUIDPipe()) id: string): Promise<{ imported: number; skipped: number }> {
    const project = await this.db.projects.findById(id).lean();
    if (!project) throw new NotFoundException('Project not found');

    const cards = await this.trello.getBoardCards(project.trelloBoardId);
    let imported = 0;
    let skipped = 0;
    for (const c of cards.sort((a, b) => a.idShort - b.idShort)) {
      const result = await this.tasks.applyChange({
        projectId: project._id,
        trelloCardId: c.id,
        source: 'SYSTEM',
        externalId: `import:${c.id}`,
        occurredAt: new Date(),
        card: {
          name: c.name,
          description: c.desc,
          idList: c.idList,
          idShort: c.idShort,
          url: c.shortUrl,
          due: c.due,
          idMembers: c.idMembers,
          labels: c.labels.map((l) => l.name).filter(Boolean),
        },
        change: { kind: 'created' },
      });
      if (result.outcome === 'applied') imported++;
      else skipped++;
    }
    await this.outbox.flushPending(100);
    return { imported, skipped };
  }

  /** n8n saves the Slack parent message timestamp (and optionally the sheet row). */
  @Patch('tasks/:id/delivery')
  async saveDelivery(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: { slackThreadTs?: unknown; sheetRow?: unknown },
  ): Promise<{ ok: true; slackThreadTs: string | null; sheetRow: number | null }> {
    const task = await this.db.tasks.findById(id).lean();
    if (!task) throw new NotFoundException('Task not found');

    const raw = body?.slackThreadTs;
    const ts = typeof raw === 'string' && /^\d+\.\d+$/.test(raw) ? raw : undefined;
    if (raw !== undefined && raw !== null && raw !== '' && !ts) {
      throw new BadRequestException('slackThreadTs must look like 1730712345.001200');
    }
    const row = Number.isInteger(body?.sheetRow) && (body.sheetRow as number) > 1 ? (body.sheetRow as number) : undefined;

    // Never replace the first thread.
    if (ts) await this.db.tasks.updateOne({ _id: id, slackThreadTs: null }, { $set: { slackThreadTs: ts } });
    if (row) await this.db.tasks.updateOne({ _id: id }, { $set: { sheetRow: row } });
    const updated = await this.db.tasks.findById(id).orFail().lean();
    return { ok: true, slackThreadTs: updated.slackThreadTs, sheetRow: updated.sheetRow };
  }

  /** Facts for the daily summary, one entry per active project (n8n WF2). */
  @Get('summary/daily')
  dailySummary(): Promise<ProjectSummary[]> {
    return this.summary.daily();
  }

  /** Vercel Cron calls GET; you can call POST by hand. */
  @Get('outbox/flush')
  flushByCron(): Promise<FlushResult> {
    return this.outbox.flushPending();
  }

  @Post('outbox/flush')
  flushByHand(): Promise<FlushResult> {
    return this.outbox.flushPending();
  }

  @Get('outbox/status')
  status(): Promise<Record<string, number>> {
    return this.db.outboxCounts();
  }
}