import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScrapeResult } from "../types.js";
import { createApi } from "./http.js";
import { JobManager, type JobManagerOptions } from "./jobs.js";

const KEY = "test-key-1234567890";
const ok = (bank: string): ScrapeResult => ({ success: true, bank, accounts: [] });
const tick = () => new Promise((r) => setTimeout(r, 5));

interface Run { bank: string; stopped: boolean; progress: (s: string) => void; resolve: (r: ScrapeResult) => void; reject: (e: Error) => void }

function setup(options: Partial<JobManagerOptions> = {}) {
  const runs: Run[] = [];
  const jobs = new JobManager(({ bank }, progress) => {
    const run = { bank, progress, stopped: false } as Run;
    const done = new Promise<ScrapeResult>((resolve, reject) => Object.assign(run, { resolve, reject }));
    runs.push(run);
    return { done, stop: () => { run.stopped = true; } };
  }, { maxConcurrent: 2, maxQueued: 2, timeoutMs: 10_000, ttlMs: 10_000, ...options });
  return { jobs, runs };
}

describe("JobManager", () => {
  it("runs a job and keeps its progress and result", async () => {
    const { jobs, runs } = setup();
    const { job } = jobs.create({ bank: "falabella" })!;
    runs[0].progress("Iniciando sesión...");
    expect(job).toMatchObject({ status: "running", progress: "Iniciando sesión..." });
    runs[0].resolve(ok("falabella"));
    await tick();
    expect(job).toMatchObject({ status: "succeeded", result: { success: true } });
  });

  it("reuses the active job of the same bank", () => {
    const { jobs, runs } = setup();
    const first = jobs.create({ bank: "falabella" })!;
    expect(jobs.create({ bank: "falabella" })).toEqual({ job: first.job, created: false });
    expect(runs).toHaveLength(1);
  });

  it("limits concurrency and queue size", async () => {
    const { jobs, runs } = setup({ maxConcurrent: 1, maxQueued: 1 });
    jobs.create({ bank: "a" });
    const queued = jobs.create({ bank: "b" })!.job;
    expect(queued.status).toBe("queued");
    expect(jobs.create({ bank: "c" })).toBeNull();
    runs[0].reject(new Error("boom"));
    await tick();
    expect(jobs.list()[0]).toMatchObject({ status: "failed", error: "boom" });
    expect(queued.status).toBe("running");
  });

  it("waits for a cancelled scrape to stop before reusing the bank", async () => {
    const { jobs, runs } = setup();
    const first = jobs.create({ bank: "a" })!.job;
    expect(jobs.remove(first.id)).toBe("cancelled");
    expect(runs[0].stopped).toBe(true);
    const second = jobs.create({ bank: "a" })!.job;
    expect(second.status).toBe("queued");
    runs[0].resolve(ok("a"));
    await tick();
    expect(first.status).toBe("cancelled");
    expect(second.status).toBe("running");
  });

  it("fails on timeout and forgets finished jobs after the TTL", async () => {
    const { jobs, runs } = setup({ timeoutMs: 20, ttlMs: 60 });
    const { job } = jobs.create({ bank: "a" })!;
    await new Promise((r) => setTimeout(r, 40));
    expect(job.status).toBe("failed");
    expect(runs[0].stopped).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(jobs.get(job.id)).toBeUndefined();
  });
});

describe("HTTP API", () => {
  let server: Server;
  let runs: Run[];
  let call: (method: string, path: string, body?: string, key?: string) => Promise<{ status: number; body: any }>;

  beforeEach(async () => {
    const s = setup();
    runs = s.runs;
    server = createApi({ apiKey: KEY, jobs: s.jobs, hasCredentials: (b) => b === "falabella" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    call = async (method, path, body, key = KEY) => {
      const res = await fetch(base + path, { method, body, headers: { Authorization: `Bearer ${key}` } });
      return { status: res.status, body: await res.json() };
    };
  });
  afterEach(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));

  it("requires the API key except on /health", async () => {
    expect((await call("GET", "/health", undefined, "x")).status).toBe(200);
    expect((await call("GET", "/jobs", undefined, "x")).status).toBe(401);
    expect((await call("POST", "/jobs", '{"bank":"falabella"}', "")).status).toBe(401);
    expect(runs).toHaveLength(0);
  });

  it("creates, polls and deletes a job", async () => {
    const created = await call("POST", "/jobs", '{"bank":"falabella"}');
    expect(created).toMatchObject({ status: 202, body: { status: "running" } });
    const path = `/jobs/${created.body.jobId}`;
    expect((await call("POST", "/jobs", '{"bank":"falabella"}')).body.jobId).toBe(created.body.jobId);
    runs[0].resolve(ok("falabella"));
    await tick();
    expect((await call("GET", path)).body).toMatchObject({ status: "succeeded", result: { bank: "falabella" } });
    expect((await call("GET", "/jobs")).body[0].result).toBeUndefined();
    expect((await call("DELETE", path)).body.outcome).toBe("deleted");
    expect((await call("GET", path)).status).toBe(404);
  });

  it("rejects invalid requests", async () => {
    for (const [body, status] of [["{", 400], ["[]", 400], ['{"bank":"nope"}', 400], ['{"bank":"constructor"}', 400],
      ['{"bank":"falabella","owner":"X"}', 400], ['{"bank":"bci"}', 422], [`{"a":"${"x".repeat(11_000)}"}`, 413]] as const) {
      expect((await call("POST", "/jobs", body)).status).toBe(status);
    }
  });
});
