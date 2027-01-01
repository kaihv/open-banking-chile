import { randomUUID } from "node:crypto";
import type { ScrapeResult, ScraperOptions } from "../types.js";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobRequest {
  bank: string;
  owner?: ScraperOptions["owner"];
}

export interface Job extends JobRequest {
  id: string;
  status: JobStatus;
  /** Último paso informado por el scraper */
  progress?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  result?: ScrapeResult;
  error?: string;
}

export interface RunHandle {
  /** Resolves or rejects only once the scrape has really stopped */
  done: Promise<ScrapeResult>;
  stop: () => void;
}

export type JobRunner = (request: JobRequest, onProgress: (step: string) => void) => RunHandle;

export interface JobManagerOptions {
  maxConcurrent: number;
  maxQueued: number;
  timeoutMs: number;
  /** How long finished jobs (and their bank data) stay in memory */
  ttlMs: number;
}

const isActive = (job: Job) => job.status === "queued" || job.status === "running";

/** In-memory job queue. Results are never written to disk because they hold bank data. */
export class JobManager {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Map<string, { bank: string; handle: RunHandle }>();
  private closed = false;

  constructor(private readonly runner: JobRunner, private readonly options: JobManagerOptions) {}

  /**
   * Queue a scrape. If the bank already has an active job, that job is returned instead:
   * parallel logins with the same user can invalidate each other or lock the account.
   */
  create(request: JobRequest): { job: Job; created: boolean } | null {
    const existing = this.list().find((j) => j.bank === request.bank && isActive(j));
    if (existing) return { job: existing, created: false };
    if (this.closed || this.list().filter((j) => j.status === "queued").length >= this.options.maxQueued) return null;

    const job: Job = { id: randomUUID(), ...request, status: "queued", createdAt: new Date().toISOString() };
    this.jobs.set(job.id, job);
    this.pump();
    return { job, created: true };
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  /** Cancel an active job, or forget a finished one. */
  remove(id: string): "cancelled" | "deleted" | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (!isActive(job)) {
      this.jobs.delete(id);
      return "deleted";
    }
    this.finish(job, "cancelled");
    this.running.get(id)?.handle.stop();
    return "cancelled";
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const pending = [...this.running.values()].map((r) => r.handle.done.catch(() => {}));
    for (const job of this.list()) if (isActive(job)) this.remove(job.id);
    await Promise.all(pending);
  }

  private pump(): void {
    for (const job of this.list()) {
      if (this.closed || this.running.size >= this.options.maxConcurrent) return;
      if (job.status !== "queued") continue;
      // A cancelled scrape may still be closing its browser
      if ([...this.running.values()].some((r) => r.bank === job.bank)) continue;
      void this.run(job);
    }
  }

  private async run(job: Job): Promise<void> {
    job.status = "running";
    job.startedAt = new Date().toISOString();
    const handle = this.runner({ bank: job.bank, owner: job.owner }, (step) => {
      if (isActive(job)) job.progress = step;
    });
    this.running.set(job.id, { bank: job.bank, handle });

    const timer = setTimeout(() => {
      this.finish(job, "failed", { error: `El scraper superó el tiempo máximo (${Math.round(this.options.timeoutMs / 1000)} s).` });
      handle.stop();
    }, this.options.timeoutMs);

    try {
      const result = await handle.done;
      if (result.success) this.finish(job, "succeeded", { result });
      else this.finish(job, "failed", { result, error: result.error || "Error desconocido" });
    } catch (error) {
      this.finish(job, "failed", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      clearTimeout(timer);
      this.running.delete(job.id);
      this.pump();
    }
  }

  /** First final status wins: a timeout or cancel is not overwritten by the late result. */
  private finish(job: Job, status: JobStatus, data: Pick<Job, "result" | "error"> = {}): void {
    if (!isActive(job)) return;
    Object.assign(job, data, { status, finishedAt: new Date().toISOString() });
    setTimeout(() => this.jobs.delete(job.id), this.options.ttlMs).unref();
  }
}
