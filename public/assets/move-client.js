/**
 * Pure Client Staging-File Move / Rename Helper
 * - <= 950 KB: fast server-side move via POST /api/blob/move
 * - > 950 KB (or 413 DIRECT_MOVE_TOO_LARGE fallback):
 *   1. POST /api/upload/presign (validate path & get presigned PUT URL)
 *   2. GET /img/<encodedFromPath> (stream via Edge Function + Blob 0.0.21)
 *   3. PUT <uploadUrl> (direct upload to Blob)
 *   4. POST /api/blob/delete (delete source ONLY after PUT succeeds)
 */

export const DIRECT_MOVE_MAX_BYTES = 950 * 1024;

export function shouldPromptLargeFileMove(fileSize = 0, promptEnabled = true) {
  if (promptEnabled === false) return false;
  const size = Number(fileSize) || 0;
  return Number.isFinite(size) && size > DIRECT_MOVE_MAX_BYTES;
}

export function encodeImgRelPath(relPath = "") {
  return String(relPath)
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function resolveMoveTargetName(fromPath = "", toName = "") {
  const oldName = String(fromPath).split("/").pop() || "";
  const dotIdx = oldName.lastIndexOf(".");
  const oldExt = dotIdx > 0 ? oldName.slice(dotIdx + 1) : "";
  const trimmed = String(toName || "").trim();
  if (!trimmed) return oldName;
  if ((!trimmed.includes(".") || trimmed.endsWith(".")) && oldExt) {
    const stem = trimmed.replace(/\.+$/, "");
    return stem ? `${stem}.${oldExt}` : oldName;
  }
  return trimmed;
}

function normalizeDir(dir = "") {
  return String(dir || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

async function parseJsonSafe(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 120)}` };
  }
}

export async function moveStagingFile({
  fromPath,
  toDir = "",
  toName = "",
  fileSize = 0,
  overwrite = false,
  authFetch,
  rawFetch = globalThis.fetch,
  onStage = () => {},
}) {
  if (typeof authFetch !== "function") {
    throw new TypeError("authFetch function is required");
  }
  if (typeof rawFetch !== "function") {
    throw new TypeError("rawFetch function is required");
  }

  const cleanFrom = String(fromPath || "").replace(/^\/+/, "");
  if (!cleanFrom) {
    return { ok: false, error: "缺少原文件路径 fromPath" };
  }

  const cleanDir = normalizeDir(toDir);
  const targetName = resolveMoveTargetName(cleanFrom, toName);
  const candidatePath = cleanDir ? `${cleanDir}/${targetName}` : targetName;
  if (candidatePath === cleanFrom) {
    return { ok: false, error: "目标路径与原路径相同，无需移动" };
  }

  async function runClientRelayMove(knownSize) {
    // 1. Validate target path and obtain presigned PUT URL (omit contentType to preserve targetName extension)
    onStage("presign");
    const presignBody = {
      dir: cleanDir,
      name: targetName,
      overwrite: Boolean(overwrite),
      ...(knownSize > 0 ? { size: knownSize } : {}),
    };
    const presignRes = await authFetch("/api/upload/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(presignBody),
    });
    const presignData = await parseJsonSafe(presignRes);
    if (!presignRes.ok || !presignData.ok || !presignData.uploadUrl) {
      return { ok: false, error: presignData.error || `HTTP ${presignRes.status}` };
    }
    if (presignData.path === cleanFrom) {
      return { ok: false, error: "目标路径与原路径相同，无需移动" };
    }

    // 2. Download source file stream from Edge Function (/img/<encodedFromPath>)
    onStage("download");
    const downloadRes = await rawFetch(`/img/${encodeImgRelPath(cleanFrom)}`, {
      cache: "no-store",
    });
    if (!downloadRes.ok) {
      return { ok: false, error: `下载源文件失败 (HTTP ${downloadRes.status})` };
    }
    const blob = await downloadRes.blob();
    if (!blob || blob.size === 0) {
      return { ok: false, error: "下载的源文件内容为空，已取消移动" };
    }

    // 3. Direct PUT to Blob presigned URL
    onStage("upload");
    const putContentType =
      presignData.headers?.["Content-Type"] || blob.type || "application/octet-stream";
    const putRes = await rawFetch(presignData.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": putContentType },
      body: blob,
    });
    if (!putRes.ok) {
      return {
        ok: false,
        error: `直传新路径失败 (HTTP ${putRes.status})，原文件已保留`,
      };
    }

    // 4. Delete original staging file only after PUT succeeds
    onStage("delete");
    const delRes = await authFetch("/api/blob/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: cleanFrom }),
    });
    const delData = await parseJsonSafe(delRes);
    if (!delRes.ok || !delData.ok) {
      return {
        ok: true,
        partialDeleteFailed: true,
        mode: "client-relay",
        oldPath: cleanFrom,
        newPath: presignData.path,
        url: presignData.url,
        markdown: presignData.markdown,
        warning: `新文件已保存到 '${presignData.path}'，但删除旧文件 '${cleanFrom}' 失败 (${delData.error || `HTTP ${delRes.status}`})，请刷新后手动删除旧文件`,
      };
    }

    return {
      ok: true,
      mode: "client-relay",
      oldPath: cleanFrom,
      newPath: presignData.path,
      url: presignData.url,
      markdown: presignData.markdown,
    };
  }

  const knownSize = Number(fileSize) || 0;
  if (knownSize > DIRECT_MOVE_MAX_BYTES) {
    return runClientRelayMove(knownSize);
  }

  onStage("direct");
  const moveRes = await authFetch("/api/blob/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fromPath: cleanFrom,
      toDir: cleanDir,
      toName: targetName,
      overwrite: Boolean(overwrite),
    }),
  });
  const moveData = await parseJsonSafe(moveRes);
  if (moveRes.ok && moveData.ok) {
    return {
      ok: true,
      mode: "direct",
      oldPath: moveData.oldPath || cleanFrom,
      newPath: moveData.newPath,
      url: moveData.url,
      markdown: moveData.markdown,
    };
  }

  if (moveRes.status === 413 && moveData.code === "DIRECT_MOVE_TOO_LARGE") {
    return runClientRelayMove(Number(moveData.size) || knownSize);
  }

  return {
    ok: false,
    error: moveData.error || `Move failed (HTTP ${moveRes.status})`,
  };
}
