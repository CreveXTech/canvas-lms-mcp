import { createHash } from "node:crypto";
import type { Config } from "./config.js";
import { logError } from "./log.js";

export class CanvasError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly path: string,
  ) {
    super(message);
    this.name = "CanvasError";
  }
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;
const ATTACHMENT_REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_ATTACHMENT_REDIRECTS = 3;

function isHttpsUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password;
}

function isAttachmentRedirect(target: URL, current: URL, initial: URL): boolean {
  if (!isHttpsUrl(target) || target.searchParams.has("access_token")) return false;
  if (target.origin === initial.origin) {
    return current.origin === initial.origin && target.pathname === initial.pathname;
  }
  if (target.port) return false;

  // Canvas can authorize this file on its separate user-content origin.
  if (/^a\d+-\d+\.cluster\d+\.canvas-user-content\.com$/.test(target.hostname)) {
    const courseFilesPath = initial.pathname.replace(/\/download$/, "/course%20files/");
    return current.origin === initial.origin &&
      (target.pathname === initial.pathname || target.pathname.startsWith(courseFilesPath)) &&
      Boolean(target.searchParams.get("sf_verifier"));
  }

  // Instructure's InstFS service and CDN use signed URLs for individual objects.
  const host = target.hostname.match(/^(cdn\.)?inst-fs-[a-z0-9-]+-prod\.inscloudgate\.net$/);
  if (!host || !target.searchParams.get("token")) return false;
  const objectPath = host[1] ? target.pathname : target.pathname.match(/^\/files(\/.+)$/)?.[1];
  return !!objectPath && /^\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\/[^/]+$/i.test(objectPath);
}

function attachmentName(disposition: string, fileId: string): string {
  const plain = disposition.match(/;\s*filename\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  let name = plain?.[1] ?? plain?.[2];
  const encoded = disposition.match(/;\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i)?.[1];
  if (encoded) {
    try {
      name = decodeURIComponent(encoded.trim());
    } catch {
      // Use the plain filename when the extended value cannot be decoded.
    }
  }
  const basename = name?.split(/[/\\]/).pop()?.replace(/\p{Cc}/gu, "").trim();
  return basename && basename !== "." && basename !== ".." ? basename : `file-${fileId}`;
}

async function readAttachment(response: Response, path: string): Promise<Buffer> {
  const tooLarge = () => new CanvasError("Canvas file exceeds the 1 MiB download limit.", undefined, path);
  if (Number(response.headers.get("content-length")) > MAX_ATTACHMENT_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const bytes = Buffer.allocUnsafe(MAX_ATTACHMENT_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, size);
      if (value.byteLength > bytes.length - size) throw tooLarge();
      bytes.set(value, size);
      size += value.byteLength;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses the `next` link out of a Canvas `Link` header.
 * Canvas paginates every collection endpoint and only advertises the next page here.
 */
function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match?.[1]) return match[1];
  }
  return null;
}

/** Short, non-reversible id for a token, so logs can tell tokens apart without leaking them. */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

function backoffMs(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000);
}

/** Retry delay honouring `Retry-After` when Canvas sends it, else exponential backoff. */
function retryDelayMs(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number.parseInt(retryAfter, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 30_000);
    }
  }
  return backoffMs(attempt);
}

export class CanvasClient {
  constructor(private readonly config: Config) {}

  /** Absolute URL for a path relative to the Canvas API root. */
  private url(pathOrUrl: string): string {
    return pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${this.config.canvasBaseUrl}${pathOrUrl}`;
  }

  private async request(pathOrUrl: string): Promise<Response> {
    const url = this.url(pathOrUrl);

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          headers: {
            Authorization: `Bearer ${this.config.canvasApiToken}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(this.config.requestTimeoutMs),
        });
      } catch (err) {
        // Timeouts and network failures are worth one more try.
        if (attempt + 1 >= MAX_ATTEMPTS) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new CanvasError(
            `Canvas API request failed: ${reason}`,
            undefined,
            pathOrUrl,
          );
        }
        await sleep(backoffMs(attempt));
        continue;
      }

      (response.ok ? console.error : logError)(
        `canvas ${response.status} ${new URL(url).pathname} token=${tokenFingerprint(this.config.canvasApiToken)}`,
      );

      if (response.ok) return response;

      if (RETRYABLE_STATUSES.has(response.status) && attempt + 1 < MAX_ATTEMPTS) {
        await sleep(retryDelayMs(response, attempt));
        continue;
      }

      const body = await response.text().catch(() => "");
      throw new CanvasError(
        `Canvas API returned ${response.status} ${response.statusText} for ${pathOrUrl}` +
          (body ? ` — ${body.slice(0, 500)}` : ""),
        response.status,
        pathOrUrl,
      );
    }
  }

  private async json<T>(response: Response, pathOrUrl: string): Promise<T> {
    try {
      return (await response.json()) as T;
    } catch {
      throw new CanvasError(
        "Canvas API returned a response that is not valid JSON",
        response.status,
        pathOrUrl,
      );
    }
  }

  /** Fetches a single Canvas object. */
  async get<T>(path: string): Promise<T> {
    const response = await this.request(path);
    return this.json<T>(response, path);
  }

  /** Downloads one course file without sending Canvas authorization to storage. */
  async downloadCourseFile(courseId: string, fileId: string) {
    if (!/^\d+$/.test(courseId) || !/^\d+$/.test(fileId)) {
      throw new CanvasError("Canvas file downloads require numeric course and file IDs.", undefined, "/courses");
    }
    const path = `/courses/${courseId}/files/${fileId}/download`;
    const initial = URL.parse(this.config.canvasBaseUrl);
    if (!initial || !isHttpsUrl(initial)) {
      throw new CanvasError("Canvas file downloads require an HTTPS Canvas origin.", undefined, path);
    }
    const installationPath = initial.pathname.match(/^(.*)\/api\/v1\/?$/)?.[1];
    if (installationPath === undefined && initial.pathname !== "/") {
      throw new CanvasError("Cannot determine the Canvas download path from the configured API URL.", undefined, path);
    }

    initial.pathname = `${installationPath ?? ""}${path}`;
    initial.search = "?download_frd=1";
    initial.hash = "";
    let url = initial;
    const signal = AbortSignal.timeout(this.config.requestTimeoutMs);
    try {
      for (let redirects = 0; ; redirects++) {
        const response = await fetch(url, {
          headers: url.origin === initial.origin
            ? { Authorization: `Bearer ${this.config.canvasApiToken}` }
            : {},
          redirect: "manual",
          signal,
        });
        if (ATTACHMENT_REDIRECTS.has(response.status)) {
          void response.body?.cancel().catch(() => {});
          const location = response.headers.get("location");
          const target = location && URL.parse(location, url.href);
          if (!target || !isAttachmentRedirect(target, url, initial)) {
            throw new CanvasError("Canvas file download redirected to an unsupported location.", undefined, path);
          }
          if (redirects === MAX_ATTACHMENT_REDIRECTS) {
            throw new CanvasError("Canvas file download exceeded the redirect limit.", undefined, path);
          }
          url = target;
          continue;
        }

        const disposition = response.headers.get("content-disposition") ?? "";
        if (response.status !== 200 || !/^attachment\s*(?:;|$)/i.test(disposition)) {
          void response.body?.cancel().catch(() => {});
          throw new CanvasError(
            `Canvas did not return a downloadable attachment (HTTP ${response.status}).`,
            response.status,
            path,
          );
        }

        return {
          filename: attachmentName(disposition, fileId),
          mimeType: response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream",
          bytes: await readAttachment(response, path),
        };
      }
    } catch (error) {
      if (error instanceof CanvasError) throw error;
      throw new CanvasError(
        signal.aborted ? "Canvas file download timed out." : "Canvas file download failed.",
        undefined,
        path,
      );
    }
  }

  /**
   * Fetches a collection, following `Link: rel="next"` until exhausted.
   * `per_page` is injected unless the caller already set it.
   */
  async list<T>(path: string): Promise<T[]> {
    const [base, query = ""] = path.split("?", 2);
    const params = new URLSearchParams(query);
    if (!params.has("per_page")) {
      params.set("per_page", String(this.config.perPage));
    }

    let url: string | null = `${base}?${params}`;
    const items: T[] = [];

    for (let page = 0; url && page < this.config.maxPages; page++) {
      const response = await this.request(url);
      const batch = await this.json<T[]>(response, url);
      if (!Array.isArray(batch)) {
        throw new CanvasError(
          "Expected a JSON array from a Canvas collection endpoint",
          response.status,
          url,
        );
      }
      items.push(...batch);
      url = nextLink(response.headers.get("link"));
    }

    return items;
  }

  /**
   * Maps over items with a bounded number of in-flight Canvas requests, so a
   * large module or file listing cannot fan out into a rate-limit storm.
   */
  async mapLimited<T, R>(
    items: readonly T[],
    fn: (item: T, index: number) => Promise<R>,
  ): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;

    const workers = Array.from(
      { length: Math.min(this.config.maxConcurrency, items.length) },
      async () => {
        while (true) {
          const index = cursor++;
          if (index >= items.length) return;
          results[index] = await fn(items[index] as T, index);
        }
      },
    );

    await Promise.all(workers);
    return results;
  }
}
