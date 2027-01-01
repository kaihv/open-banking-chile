import { fork } from "node:child_process";
import { getBank } from "../index.js";
import type { ScrapeResult } from "../types.js";
import type { JobRequest, RunHandle } from "./jobs.js";

const WORKER_FLAG = "--worker";
const KILL_GRACE_MS = 8_000;

type WorkerMessage = { type: "progress"; step: string } | { type: "result"; result: ScrapeResult };

export const isWorker = () => process.argv.includes(WORKER_FLAG);

/** Credentials use the same env vars as the CLI: <BANK>_RUT and <BANK>_PASS */
export function getCredentials(bank: string): { rut: string; password: string } | null {
  const prefix = bank.toUpperCase();
  const rut = process.env[`${prefix}_RUT`];
  const password = process.env[`${prefix}_PASS`];
  return rut && password ? { rut, password } : null;
}

/** Run a scrape in a child process, so a hung browser can be killed without affecting the API. */
export function runInWorker(request: JobRequest, onProgress: (step: string) => void): RunHandle {
  const child = fork(process.argv[1], [WORKER_FLAG], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let result: ScrapeResult | undefined;
  let killTimer: NodeJS.Timeout | undefined;

  const done = new Promise<ScrapeResult>((resolve, reject) => {
    child.on("message", (message: WorkerMessage) => {
      if (message.type === "progress") onProgress(message.step);
      else result = message.result;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(killTimer);
      if (result) resolve(result);
      else reject(new Error(`El proceso del scraper terminó sin resultado (${signal ?? `código ${code}`}).`));
    });
  });

  child.send(request);

  return {
    done,
    stop: () => {
      // Puppeteer and Playwright close Chrome on SIGTERM; SIGKILL is the fallback
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    },
  };
}

/** Child process entry point. */
export function startWorker(): void {
  const send = (message: WorkerMessage) =>
    new Promise<void>((resolve) => process.send!(message, () => resolve()));

  process.once("message", async (request: JobRequest) => {
    const fail = (error: string): ScrapeResult => ({ success: false, bank: request.bank, accounts: [], error });
    let result: ScrapeResult;
    try {
      const bank = getBank(request.bank);
      const credentials = getCredentials(request.bank);
      if (!bank || !credentials) {
        result = fail("Banco o credenciales no disponibles.");
      } else {
        result = await bank.scrape({
          ...credentials,
          chromePath: process.env.CHROME_PATH,
          ...(request.owner && { owner: request.owner }),
          onProgress: (step) => void send({ type: "progress", step }),
        });
      }
    } catch (error) {
      result = fail(error instanceof Error ? error.message : String(error));
    }
    const { screenshot: _screenshot, debug, ...rest } = result;
    await send({ type: "result", result: result.success ? rest : { ...rest, debug } });
    process.exit(0);
  });
}
