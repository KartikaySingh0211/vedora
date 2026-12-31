import {
  Injectable,
  Logger,
  OnModuleInit,
  BeforeApplicationShutdown,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { retentionEnabled } from './retry-store';
import { retryEnabled } from './job-lifecycle';
import { TranscoderService } from './transcoder.service';

@Injectable()
export class TranscoderProcessor
  implements OnModuleInit, BeforeApplicationShutdown
{
  private readonly logger = new Logger(TranscoderProcessor.name);

  private scheduling = false;
  private purging = false;

  constructor(private readonly transcoderService: TranscoderService) {}

  onModuleInit(): void {
    const role = process.env.APP_ROLE || 'monolith';
    this.logger.log(`TranscoderProcessor initialized with APP_ROLE=${role}.`);
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    await this.transcoderService.shutdown(signal);
  }

  /**
   * Periodic queue polling worker to process pending transcoding jobs.
   * Active only when APP_ROLE is 'worker' or 'monolith'. Concurrency is bounded to 1.
   */
  @Interval(4000)
  async handleQueuePolling(): Promise<void> {
    const role = process.env.APP_ROLE || 'monolith';
    if (role === 'api') {
      return;
    }

    try {
      await this.transcoderService.processNextJob();
    } catch {
      this.logger.warn('Transcoder worker polling unavailable.');
    }
  }

  @Interval(4000)
  async handleRetryScheduling(): Promise<void> {
    const role = process.env.APP_ROLE || 'monolith';
    if (
      (role !== 'worker' && role !== 'monolith') ||
      !retryEnabled() ||
      this.scheduling
    )
      return;

    this.scheduling = true;
    try {
      await this.transcoderService.dispatchDueRetries();
    } catch {
      this.logger.warn('Retry scan unavailable. Waiting for next poll.');
    } finally {
      this.scheduling = false;
    }
  }

  @Interval(60000)
  async handleEvidenceRetention(): Promise<void> {
    const role = process.env.APP_ROLE || 'monolith';
    if (
      (role !== 'worker' && role !== 'monolith') ||
      !retentionEnabled() ||
      this.purging
    )
      return;

    this.purging = true;
    try {
      await this.transcoderService.purgeExpiredEvidence();
    } catch {
      this.logger.warn('Evidence retention failed. Waiting for next interval.');
    } finally {
      this.purging = false;
    }
  }

  /**
   * Periodic background sweeper to reconcile stale dispatches, stranded uploads, and expired worker leases.
   * Active only when APP_ROLE is 'worker' or 'monolith'.
   */
  @Interval(60000)
  async handleRecoverySweeper(): Promise<void> {
    const role = process.env.APP_ROLE || 'monolith';
    if (role === 'api') {
      return;
    }

    try {
      await this.transcoderService.recoverStuckJobs();
    } catch {
      this.logger.warn('Transcoder recovery sweeper unavailable.');
    }
  }
}
