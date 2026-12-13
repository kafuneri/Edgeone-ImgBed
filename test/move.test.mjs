import test from "node:test";
import assert from "node:assert/strict";
import {
  DIRECT_MOVE_MAX_BYTES,
  encodeImgRelPath,
  resolveMoveTargetName,
  shouldPromptLargeFileMove,
  moveStagingFile,
} from "../public/assets/move-client.js";

test("shouldPromptLargeFileMove triggers only above 950 KB when enabled", () => {
  assert.equal(shouldPromptLargeFileMove(DIRECT_MOVE_MAX_BYTES, true), false);
  assert.equal(shouldPromptLargeFileMove(DIRECT_MOVE_MAX_BYTES + 1, true), true);
  assert.equal(shouldPromptLargeFileMove(19 * 1024 * 1024, undefined), true);
  assert.equal(shouldPromptLargeFileMove(19 * 1024 * 1024, false), false);
  assert.equal(shouldPromptLargeFileMove(0, true), false);
});

test("resolveMoveTargetName preserves original name when empty and keeps source extension when omitted", () => {
  assert.equal(resolveMoveTargetName("photos/cover.png", ""), "cover.png");
  assert.equal(resolveMoveTargetName("photos/cover.png", "   "), "cover.png");
  assert.equal(resolveMoveTargetName("photos/cover.png", "banner"), "banner.png");
  assert.equal(resolveMoveTargetName("photos/cover.png", "banner."), "banner.png");
  assert.equal(resolveMoveTargetName("photos/cover.png", "banner.webp"), "banner.webp");
  assert.equal(resolveMoveTargetName("scripts/deploy.sh", "release"), "release.sh");
});

test("encodeImgRelPath percent-encodes non-ASCII segments while preserving slashes", () => {
  assert.equal(
    encodeImgRelPath("中文目录/测试 视频.mp4"),
    "%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95/%E6%B5%8B%E8%AF%95%20%E8%A7%86%E9%A2%91.mp4"
  );
});

test("moveStagingFile uses fast /api/blob/move when fileSize <= 950 KB", async () => {
  const calls = [];
  const stages = [];

  const result = await moveStagingFile({
    fromPath: "drafts/thumb.webp",
    toDir: "gallery",
    toName: "final.webp",
    fileSize: DIRECT_MOVE_MAX_BYTES,
    authFetch: async (url, init) => {
      calls.push({ kind: "auth", url, init });
      return new Response(
        JSON.stringify({
          ok: true,
          oldPath: "drafts/thumb.webp",
          newPath: "gallery/final.webp",
          url: "https://img.example.com/img/gallery/final.webp",
          markdown: "![final.webp](https://img.example.com/img/gallery/final.webp)",
        }),
        { status: 200 }
      );
    },
    rawFetch: async (url, init) => {
      calls.push({ kind: "raw", url, init });
      throw new Error("rawFetch should not be called for small direct move");
    },
    onStage: (stage) => stages.push(stage),
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, "direct");
  assert.equal(result.newPath, "gallery/final.webp");
  assert.deepEqual(stages, ["direct"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/blob/move");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    fromPath: "drafts/thumb.webp",
    toDir: "gallery",
    toName: "final.webp",
    overwrite: false,
  });
});

test("moveStagingFile uses 4-step presign -> download -> PUT -> delete relay when fileSize > 950 KB", async () => {
  const calls = [];
  const stages = [];
  const sourcePayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

  const result = await moveStagingFile({
    fromPath: "中文目录/大视频 01.mp4",
    toDir: "videos",
    toName: "clip",
    fileSize: 10 * 1024 * 1024,
    authFetch: async (url, init) => {
      calls.push({ kind: "auth", url, method: init.method, body: JSON.parse(init.body) });
      if (url === "/api/upload/presign") {
        return new Response(
          JSON.stringify({
            ok: true,
            uploadUrl: "https://cos.example.com/signed-put?sig=abc",
            method: "PUT",
            headers: { "Content-Type": "video/mp4" },
            path: "videos/clip.mp4",
            url: "https://img.example.com/img/videos/clip.mp4",
            markdown: '<video src="https://img.example.com/img/videos/clip.mp4" controls width="100%"></video>',
          }),
          { status: 200 }
        );
      }
      if (url === "/api/blob/delete") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected authFetch call: ${url}`);
    },
    rawFetch: async (url, init = {}) => {
      const headers = new Headers(init.headers || {});
      if (!init.method || init.method === "GET") {
        calls.push({ kind: "raw-get", url, cache: init.cache });
        return new Response(sourcePayload, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      const bodyBytes = new Uint8Array(await init.body.arrayBuffer());
      calls.push({
        kind: "raw-put",
        url,
        method: init.method,
        contentType: headers.get("Content-Type"),
        bytes: bodyBytes,
      });
      return new Response(null, { status: 200 });
    },
    onStage: (stage) => stages.push(stage),
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, "client-relay");
  assert.equal(result.oldPath, "中文目录/大视频 01.mp4");
  assert.equal(result.newPath, "videos/clip.mp4");
  assert.deepEqual(stages, ["presign", "download", "upload", "delete"]);

  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, "/api/upload/presign");
  assert.equal("contentType" in calls[0].body, false);
  assert.deepEqual(calls[0].body, {
    dir: "videos",
    name: "clip.mp4",
    overwrite: false,
    size: 10 * 1024 * 1024,
  });

  assert.equal(calls[1].kind, "raw-get");
  assert.equal(
    calls[1].url,
    "/img/%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95/%E5%A4%A7%E8%A7%86%E9%A2%91%2001.mp4"
  );
  assert.equal(calls[1].cache, "no-store");

  assert.equal(calls[2].kind, "raw-put");
  assert.equal(calls[2].url, "https://cos.example.com/signed-put?sig=abc");
  assert.equal(calls[2].contentType, "video/mp4");
  assert.deepEqual(calls[2].bytes, sourcePayload);

  assert.equal(calls[3].url, "/api/blob/delete");
  assert.deepEqual(calls[3].body, { path: "中文目录/大视频 01.mp4" });
});

test("moveStagingFile falls back to 4-step relay when fileSize is unknown and /api/blob/move returns 413 DIRECT_MOVE_TOO_LARGE", async () => {
  const calls = [];
  const stages = [];

  const result = await moveStagingFile({
    fromPath: "bundle.zip",
    toDir: "archive",
    toName: "bundle.zip",
    fileSize: 0,
    authFetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(url);
      if (url === "/api/blob/move") {
        return new Response(
          JSON.stringify({
            ok: false,
            code: "DIRECT_MOVE_TOO_LARGE",
            size: 5 * 1024 * 1024,
          }),
          { status: 413 }
        );
      }
      if (url === "/api/upload/presign") {
        assert.equal(body.size, 5 * 1024 * 1024);
        return new Response(
          JSON.stringify({
            ok: true,
            uploadUrl: "https://cos.example.com/put-zip",
            headers: { "Content-Type": "application/zip" },
            path: "archive/bundle.zip",
            url: "https://img.example.com/img/archive/bundle.zip",
            markdown: "[bundle.zip](https://img.example.com/img/archive/bundle.zip)",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/blob/delete") {
        assert.equal(body.path, "bundle.zip");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected url: ${url}`);
    },
    rawFetch: async (url, init = {}) => {
      calls.push(`${init.method || "GET"} ${url}`);
      if (!init.method || init.method === "GET") {
        return new Response(new Uint8Array([80, 75, 3, 4]), { status: 200 });
      }
      return new Response(null, { status: 200 });
    },
    onStage: (stage) => stages.push(stage),
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, "client-relay");
  assert.deepEqual(stages, ["direct", "presign", "download", "upload", "delete"]);
  assert.deepEqual(calls, [
    "/api/blob/move",
    "/api/upload/presign",
    "GET /img/bundle.zip",
    "PUT https://cos.example.com/put-zip",
    "/api/blob/delete",
  ]);
});

test("moveStagingFile safety guards prevent no-op, delete on presign/PUT failure, and report partial delete failure", async () => {
  // 1. No-op same-path move aborts before any network call
  const sameRes = await moveStagingFile({
    fromPath: "blog/hero.png",
    toDir: "/blog/",
    toName: "hero",
    fileSize: 2 * 1024 * 1024,
    authFetch: async () => {
      throw new Error("Should not call network on same-path move");
    },
    rawFetch: async () => {
      throw new Error("Should not call rawFetch on same-path move");
    },
  });
  assert.equal(sameRes.ok, false);
  assert.match(sameRes.error, /相同/);

  // 2. 409 conflict on presign aborts before download / PUT / delete
  let rawCalled = false;
  let deleteCalled = false;
  const conflictRes = await moveStagingFile({
    fromPath: "a.mp4",
    toDir: "dest",
    toName: "a.mp4",
    fileSize: 2 * 1024 * 1024,
    authFetch: async (url) => {
      if (url === "/api/upload/presign") {
        return new Response(JSON.stringify({ ok: false, error: "已存在同名文件" }), { status: 409 });
      }
      if (url === "/api/blob/delete") deleteCalled = true;
      throw new Error(`Unexpected call: ${url}`);
    },
    rawFetch: async () => {
      rawCalled = true;
      return new Response(null, { status: 200 });
    },
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(rawCalled, false);
  assert.equal(deleteCalled, false);

  // 3. PUT failure aborts immediately and NEVER deletes source
  deleteCalled = false;
  const putFailRes = await moveStagingFile({
    fromPath: "a.mp4",
    toDir: "dest",
    toName: "b.mp4",
    fileSize: 2 * 1024 * 1024,
    authFetch: async (url) => {
      if (url === "/api/upload/presign") {
        return new Response(
          JSON.stringify({
            ok: true,
            uploadUrl: "https://cos.example.com/fail-put",
            headers: { "Content-Type": "video/mp4" },
            path: "dest/b.mp4",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/blob/delete") deleteCalled = true;
      throw new Error(`Unexpected call: ${url}`);
    },
    rawFetch: async (url, init = {}) => {
      if (!init.method || init.method === "GET") {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return new Response("Forbidden", { status: 500 });
    },
  });
  assert.equal(putFailRes.ok, false);
  assert.match(putFailRes.error, /500/);
  assert.equal(deleteCalled, false);

  // 4. Delete failure after successful PUT returns partialDeleteFailed warning
  const partialRes = await moveStagingFile({
    fromPath: "a.mp4",
    toDir: "dest",
    toName: "b.mp4",
    fileSize: 2 * 1024 * 1024,
    authFetch: async (url) => {
      if (url === "/api/upload/presign") {
        return new Response(
          JSON.stringify({
            ok: true,
            uploadUrl: "https://cos.example.com/ok-put",
            headers: { "Content-Type": "video/mp4" },
            path: "dest/b.mp4",
            url: "https://img.example.com/img/dest/b.mp4",
            markdown: "md",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/blob/delete") {
        return new Response(JSON.stringify({ ok: false, error: "delete timeout" }), { status: 500 });
      }
      throw new Error(`Unexpected call: ${url}`);
    },
    rawFetch: async (url, init = {}) => {
      if (!init.method || init.method === "GET") {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return new Response(null, { status: 200 });
    },
  });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.partialDeleteFailed, true);
  assert.match(partialRes.warning, /delete timeout/);
});
