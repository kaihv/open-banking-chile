import { config } from "dotenv";
import { createApi } from "./api/http.js";
import { JobManager } from "./api/jobs.js";
import { getCredentials, isWorker, runInWorker, startWorker } from "./api/worker.js";

config({ quiet: true });

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`Error: ${name} debe ser un entero mayor que 0.`);
    process.exit(1);
  }
  return value;
}

function startServer(): void {
  const apiKey = process.env.API_KEY ?? "";
  if (apiKey.length < 16) {
    console.error("Error: define API_KEY (mínimo 16 caracteres). Ejemplo: openssl rand -hex 32");
    process.exit(1);
  }

  const jobs = new JobManager(runInWorker, {
    maxConcurrent: envInt("MAX_CONCURRENT_JOBS", 2),
    maxQueued: 20,
    timeoutMs: envInt("JOB_TIMEOUT_SEC", 600) * 1000,
    ttlMs: envInt("JOB_TTL_MIN", 60) * 60_000,
  });
  const port = envInt("PORT", 3000);
  const host = process.env.HOST || "127.0.0.1";
  const server = createApi({ apiKey, jobs, hasCredentials: (bank) => getCredentials(bank) !== null });
  server.listen(port, host, () => console.log(`API escuchando en http://${host}:${port}`));

  const stop = () => {
    server.close();
    void jobs.shutdown().then(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (isWorker()) startWorker();
else startServer();
