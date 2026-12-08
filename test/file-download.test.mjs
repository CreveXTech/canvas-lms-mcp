import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";

const canvasOrigin = "https://canvas.example.test";
const downloadUrl = `${canvasOrigin}/courses/12/files/34/download?download_frd=1`;
const filesDomainUrl = "https://a1-12.cluster2.canvas-user-content.com/courses/12/files/34/course%20files/handout.docx?download_frd=1&sf_verifier=file-signature";
const storageObject = "01234567-89ab-cdef-0123-456789abcdef/handout.docx?token=storage-signature";
const storageUrl = `https://inst-fs-iad-prod.inscloudgate.net/files/${storageObject}&download=1`;
const cdnUrl = `https://cdn.inst-fs-iad-prod.inscloudgate.net/${storageObject}&download=1`;
const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const limit = 1024 * 1024;
const attachmentHeaders = {
  "content-type": docxMime,
  "content-disposition": "attachment; filename=handout.docx; filename*=UTF-8''Caf%C3%A9.docx",
};

async function openClient(t, fetchMock, config = {}) {
  const fetch = t.mock.method(globalThis, "fetch", fetchMock);
  const server = createServer({
    canvasBaseUrl: `${canvasOrigin}/api/v1`,
    canvasApiToken: "test-bearer",
    requestTimeoutMs: 1000,
    enabledTools: [],
    disabledTools: [],
    ...config,
  });
  const client = new Client({ name: "file-download-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const download = () => client.callTool({
    name: "download_course_file",
    arguments: { course_id: "12", file_id: "34" },
  });
  return { fetch, client, download };
}

test("downloads the course file as an MCP embedded resource", async (t) => {
  const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]);
  const { client, download } = await openClient(t, (url, request) => {
    assert.equal(url.href, downloadUrl);
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers.Authorization, "Bearer test-bearer");
    return new Response(bytes, { headers: attachmentHeaders });
  });
  const { tools } = await client.listTools();
  const tool = tools.find(({ name }) => name === "download_course_file");
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.required, ["course_id", "file_id"]);

  const result = await download();
  assert.equal(result.isError, undefined);
  const [{ type, resource }] = result.content;
  assert.equal(type, "resource");
  assert.equal(resource.mimeType, docxMime);
  assert.equal(decodeURIComponent(new URL(resource.uri).pathname.split("/").pop()), "Café.docx");
  assert.deepEqual(Buffer.from(resource.blob, "base64"), bytes);
});

test("preserves the Canvas installation path and accepts the exact byte limit", async (t) => {
  const { download } = await openClient(t, (url, request) => {
    assert.equal(url.href, `${canvasOrigin}/canvas/courses/12/files/34/download?download_frd=1`);
    assert.equal(request.headers.Authorization, "Bearer test-bearer");
    return new Response(new Uint8Array(limit), {
      headers: { ...attachmentHeaders, "content-length": String(limit) },
    });
  }, { canvasBaseUrl: `${canvasOrigin}/canvas/api/v1` });
  const result = await download();
  assert.equal(result.content[0].type, "resource");
  assert.equal(Buffer.from(result.content[0].resource.blob, "base64").length, limit);
});

test("returns access denials without following a Location header or echoing the body", async (t) => {
  for (const status of [401, 403]) {
    await t.test(String(status), async (t) => {
      const { fetch, download } = await openClient(t, () => new Response("private response", {
        status,
        headers: { location: cdnUrl },
      }));
      const result = await download();
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, new RegExp(`HTTP ${status}`));
      assert.doesNotMatch(JSON.stringify(result), /private response|storage-signature/);
      assert.equal(fetch.mock.callCount(), 1);
    });
  }
});

test("rejects a successful HTML response without an attachment disposition", async (t) => {
  const { download } = await openClient(t, () => new Response("<html>Sign in</html>", {
    headers: { "content-type": "text/html" },
  }));
  const result = await download();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /did not return a downloadable attachment/);
  assert.doesNotMatch(JSON.stringify(result), /Sign in/);
});

test("follows the Canvas file route and signed InstFS redirects without forwarding the bearer", async (t) => {
  const { fetch, download } = await openClient(t, (url, request) => {
    assert.equal(request.redirect, "manual");
    if (url.origin === canvasOrigin) {
      assert.equal(request.headers.Authorization, "Bearer test-bearer");
      return Response.redirect(filesDomainUrl);
    }
    assert.equal(new Headers(request.headers).has("authorization"), false);
    if (url.href === filesDomainUrl) return Response.redirect(storageUrl);
    if (url.href === storageUrl) return Response.redirect(cdnUrl);
    assert.equal(url.href, cdnUrl);
    return new Response("download", { headers: attachmentHeaders });
  });
  const result = await download();
  assert.equal(result.content[0].type, "resource");
  assert.doesNotMatch(JSON.stringify(result), /file-signature|storage-signature/);
  assert.equal(fetch.mock.callCount(), 4);
});

test("rejects unsupported, credentialed, and looping redirects", async (t) => {
  for (const [name, location, requests] of [
    ["external host", "https://other.example.test/handout.docx", 1],
    ["different Canvas file", `${canvasOrigin}/courses/12/files/99/download`, 1],
    ["wrong file on Canvas files domain", filesDomainUrl.replace("/files/34/", "/files/99/"), 1],
    ["unsigned Canvas files domain URL", filesDomainUrl.replace("&sf_verifier=file-signature", ""), 1],
    ["credentials", cdnUrl.replace("https://", "https://user:pass@"), 1],
    ["HTTP downgrade", cdnUrl.replace("https:", "http:"), 1],
    ["unsigned CDN object", cdnUrl.split("?", 1)[0], 1],
    ["wrong storage path", storageUrl.replace("/files/", "/other/"), 1],
    ["API credential in URL", `${downloadUrl}&access_token=test-bearer`, 1],
    ["loop", downloadUrl, 4],
  ]) {
    await t.test(name, async (t) => {
      const { fetch, download } = await openClient(t, () => Response.redirect(location));
      const result = await download();
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /unsupported location|exceeded the redirect limit/);
      assert.equal(fetch.mock.callCount(), requests);
    });
  }
});

test("caps both declared and streamed bytes", async (t) => {
  for (const declared of [true, false]) {
    await t.test(declared ? "declared length" : "streamed length", async (t) => {
      let canceled = false;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(limit));
          controller.enqueue(new Uint8Array(1));
        },
        cancel() { canceled = true; },
      });
      const headers = { ...attachmentHeaders };
      if (declared) headers["content-length"] = String(limit + 1);
      const { download } = await openClient(t, () => new Response(stream, { headers }));
      const result = await download();
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /exceeds the 1 MiB download limit/);
      assert.equal(canceled, true);
    });
  }
});

test("times out a stalled attachment body after receiving the headers", async (t) => {
  const { download } = await openClient(
    t,
    (_url, { signal }) => new Response(new ReadableStream({
      async pull(controller) {
        await setTimeout(1000, undefined, { signal });
        controller.close();
      },
    }), { headers: attachmentHeaders }),
    { requestTimeoutMs: 25 },
  );
  const result = await download();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timed out/);
});
