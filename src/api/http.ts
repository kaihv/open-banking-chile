import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { listBanks } from "../index.js";
import type { Job, JobManager, JobRequest } from "./jobs.js";

const MAX_BODY_BYTES = 10_000;

export interface ApiOptions {
  apiKey: string;
  jobs: JobManager;
  hasCredentials: (bank: string) => boolean;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Body demasiado grande.");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "El body debe ser JSON válido.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "El body debe ser un objeto JSON.");
  }
  return body as Record<string, unknown>;
}

function parseJobRequest(body: Record<string, unknown>, hasCredentials: ApiOptions["hasCredentials"]): JobRequest {
  const { bank, owner } = body;
  if (typeof bank !== "string" || !listBanks().some((b) => b.id === bank) ) {
    throw new HttpError(400, `"bank" debe ser uno de: ${listBanks().map((b) => b.id).join(", ")}`);
  }
  if (owner !== undefined && owner !== "T" && owner !== "A" && owner !== "B") {
    throw new HttpError(400, '"owner" debe ser T, A o B.');
  }
  if (!hasCredentials(bank)) {
    const prefix = bank.toUpperCase();
    throw new HttpError(422, `Faltan ${prefix}_RUT y ${prefix}_PASS en el servidor.`);
  }
  return { bank, ...(owner && { owner }) };
}

function present({ id, result, ...job }: Job, withResult: boolean) {
  return { jobId: id, ...job, ...(withResult && result && { result }) };
}

export function createApi({ apiKey, jobs, hasCredentials }: ApiOptions): Server {
  const expected = sha256(`Bearer ${apiKey}`);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];
    const route = `${req.method} ${path}`;

    if (route === "GET /health") return send(res, 200, { status: "ok" });

    if (!timingSafeEqual(sha256(req.headers.authorization ?? ""), expected)) {
      return send(res, 401, { error: "API key inválida o ausente." }, { "WWW-Authenticate": "Bearer" });
    }

    if (route === "GET /banks") {
      return send(res, 200, listBanks().map((b) => ({ ...b, configured: hasCredentials(b.id) })));
    }
    if (route === "GET /jobs") return send(res, 200, jobs.list().map((j) => present(j, false)));
    if (route === "POST /jobs") {
      const outcome = jobs.create(parseJobRequest(await readJson(req), hasCredentials));
      if (!outcome) throw new HttpError(503, "Cola llena. Intenta más tarde.");
      return send(res, outcome.created ? 202 : 200, present(outcome.job, false), {
        Location: `/jobs/${outcome.job.id}`,
      });
    }

    const id = path.match(/^\/jobs\/([^/]+)$/)?.[1];
    if (id && req.method === "GET") {
      const job = jobs.get(id);
      if (job) return send(res, 200, present(job, true));
    }
    if (id && req.method === "DELETE") {
      const outcome = jobs.remove(id);
      if (outcome) return send(res, 200, { jobId: id, outcome });
    }
    throw new HttpError(404, id ? "Job no encontrado o expirado." : "Ruta no encontrada.");
  }

  return createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      console.error("Error interno:", error);
      if (!res.headersSent) send(res, 500, { error: "Error interno." });
    });
  });
}
