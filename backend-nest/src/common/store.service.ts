import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, extname } from 'node:path';
import { randomBytes } from 'node:crypto';

import { loadConfig } from '../config/configuration';
import {
  Job,
  emptyMetrics,
  emptyStages,
  emptyUsage,
  TargetLanguage,
} from './models';

export interface JobEvent {
  event: 'job' | 'stage' | 'partial' | 'snapshot';
  jobId: string;
  [key: string]: unknown;
}

/**
 * Jobs live on disk, one directory each.
 *
 * No database: every intermediate - transcript, per-line audio, the rendered
 * video - stays inspectable by hand, which is worth more than query power while
 * the pipeline is still being tuned.
 */
@Injectable()
export class StoreService {
  private readonly config = loadConfig();
  private readonly bus = new EventEmitter();

  constructor() {
    // Node's default of 10 listeners is quickly hit by several browser tabs
    // watching the same job.
    this.bus.setMaxListeners(0);
    mkdirSync(this.config.jobsDir, { recursive: true });
  }

  newJobId(): string {
    return randomBytes(6).toString('hex');
  }

  jobDir(jobId: string): string {
    const dir = join(this.config.jobsDir, jobId);
    mkdirSync(join(dir, 'tts'), { recursive: true });
    return dir;
  }

  pathFor(jobId: string, name: string): string {
    return join(this.jobDir(jobId), name);
  }

  ttsPath(jobId: string, segmentId: number): string {
    return join(
      this.jobDir(jobId),
      'tts',
      `seg_${String(segmentId).padStart(4, '0')}.wav`,
    );
  }

  ttsMetaPath(jobId: string, segmentId: number): string {
    return this.ttsPath(jobId, segmentId).replace(/\.wav$/, '.json');
  }

  bedPath(jobId: string): string {
    return this.pathFor(jobId, 'bed.wav');
  }

  vocalsPath(jobId: string): string {
    return this.pathFor(jobId, 'vocals.wav');
  }

  sourcePath(job: Job): string {
    const suffix = extname(job.filename) || '.mp4';
    return this.pathFor(job.id, `source${suffix}`);
  }

  /** Write via a temp file and rename, so a crash cannot leave torn JSON. */
  writeJsonAtomic(path: string, payload: unknown): void {
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf-8');
    renameSync(temp, path);
  }

  saveJob(job: Job): void {
    this.writeJsonAtomic(this.pathFor(job.id, 'job.json'), job);
  }

  loadJob(jobId: string): Job | null {
    const path = join(this.config.jobsDir, jobId, 'job.json');
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as Job;
    } catch {
      return null;
    }
  }

  listJobs(): Array<Pick<Job, 'id' | 'filename' | 'status' | 'createdAt' | 'targetLanguage'>> {
    if (!existsSync(this.config.jobsDir)) return [];
    return readdirSync(this.config.jobsDir)
      .filter((name) => {
        const full = join(this.config.jobsDir, name);
        return existsSync(full) && statSync(full).isDirectory();
      })
      .map((name) => this.loadJob(name))
      .filter((job): job is Job => job !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ id, filename, status, createdAt, targetLanguage }) => ({
        id,
        filename,
        status,
        createdAt,
        targetLanguage,
      }));
  }

  deleteJob(jobId: string): void {
    rmSync(join(this.config.jobsDir, jobId), { recursive: true, force: true });
  }

  createJob(input: {
    filename: string;
    targetLanguage: TargetLanguage;
    speakerHint: number | null;
    confirmSpeakers: boolean;
    preferredVoices: string[];
  }): Job {
    const job: Job = {
      id: this.newJobId(),
      createdAt: new Date().toISOString(),
      status: 'queued',
      filename: input.filename,
      targetLanguage: input.targetLanguage,
      speakerHint: input.speakerHint,
      preferredVoices: input.preferredVoices,
      confirmSpeakers: input.confirmSpeakers,
      speakersConfirmed: false,
      duration: null,
      sourceLanguage: null,
      separationMethod: null,
      separationDegraded: false,
      stages: emptyStages(),
      segments: [],
      speakers: [],
      usage: emptyUsage(),
      metrics: emptyMetrics(),
      error: null,
    };
    this.jobDir(job.id);
    this.saveJob(job);
    return job;
  }

  // --- progress fan-out -----------------------------------------------------

  publish(jobId: string, event: Omit<JobEvent, 'jobId'>): void {
    this.bus.emit(jobId, { ...event, jobId });
  }

  subscribe(jobId: string, listener: (event: JobEvent) => void): () => void {
    this.bus.on(jobId, listener);
    return () => this.bus.off(jobId, listener);
  }
}
