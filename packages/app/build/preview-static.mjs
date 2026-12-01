/**
 * preview 静态修正：`/images/*.bin`（tree/erofs 的 16 MiB 分片）与旧的 `*.erofs` 必须按
 * 原始字节 + Range 直出，不能让 Vite preview 的压缩中间件碰它 —— sirv 不认识这些扩展名、
 * Content-Type 落到 text/plain，压缩后的 206 会丢掉 `Content-Length` 语义（浏览器报
 * ERR_CONTENT_LENGTH_MISMATCH）。这里在 `configurePreviewServer` 里直接写响应绕开压缩。
 */

import { createReadStream, statSync } from "node:fs";
import { resolve } from "node:path";

/** 只接管 `/images/**.(bin|erofs)`（分片镜像与旧的单文件镜像都按 Range 读）。 */
const IMAGE_PATH = /^\/images\/[A-Za-z0-9._-]+\.(?:bin|erofs)$/u;

/**
 * 缺失的镜像资产必须回 404，**不能**落到 SPA fallback。
 *
 * `vite dev` / `vite preview` 对不存在的路径会回 `200` + index.html（约 2 KB）。分片读取
 * 分不清它和"服务器忽略 Range 的整片"，而且这条 200 还会被浏览器缓存成一条脏缓存 ——
 * 表现是分片恢复了仍然 `mount: … I/O error`。宁可在这里诚实地 404。
 */
function sendMissingImage(res, pathname) {
  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(
    `missing static image asset: ${pathname}\n` +
      "Run `pnpm --filter @dshweb/app worker:assets` (or `pnpm build`) and reload.\n",
  );
}

/** `bytes=start-end` / `bytes=start-` / `bytes=-suffix`（不支持多段，返回 undefined 交回 416）。 */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return undefined;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return undefined;
  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return undefined;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
    if (start >= size) return undefined;
    end = Math.min(end, size - 1);
    if (start > end) return undefined;
  }
  return { start, end };
}

export function previewStaticAssets() {
  return {
    name: "dshweb:preview-static-assets",

    /**
     * dev：`public/` 由 Vite 自己按 Range 直出，但**缺失的文件会落到 SPA fallback**。
     * 这里只拦"文件不存在"的情况；存在就交回 Vite（Range/206 由它负责）。
     */
    configureServer(server) {
      const publicDir =
        server.config.publicDir === false
          ? null
          : resolve(server.config.root, String(server.config.publicDir));
      if (publicDir === null) return;
      server.middlewares.use((req, res, next) => {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") return next();
        let pathname;
        try {
          pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
        } catch {
          return next();
        }
        if (!IMAGE_PATH.test(pathname)) return next();
        const file = resolve(publicDir, `.${pathname}`);
        try {
          if (statSync(file).isFile()) return next();
        } catch {
          // 文件不存在：下面的 404 才是诚实的答案。
        }
        sendMissingImage(res, pathname);
      });
    },

    configurePreviewServer(server) {
      const clientBuild = server.config.environments?.client?.build;
      const outDir = clientBuild?.outDir ?? server.config.build.outDir;
      const distDir = resolve(server.config.root, outDir);
      const headers = server.config.preview.headers ?? {};

      server.middlewares.use((req, res, next) => {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") return next();
        let pathname;
        try {
          pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
        } catch {
          return next();
        }
        if (!IMAGE_PATH.test(pathname)) return next();

        const file = resolve(distDir, `.${pathname}`);
        let stats;
        try {
          stats = statSync(file);
        } catch {
          // 不能在 preview 里 `next()`：那会落到 sirv 的 SPA fallback（200 + index.html）。
          sendMissingImage(res, pathname);
          return;
        }
        if (!stats.isFile()) {
          sendMissingImage(res, pathname);
          return;
        }

        for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        // 非文本 MIME：即使中间件顺序变化，压缩中间件也不会认它（兜底防线）。
        res.setHeader("Content-Type", "application/octet-stream");
        // 发行版/树容器只以带内容 hash 的名字发布；immutable 安全，Range/206 仍按需。
        res.setHeader(
          "Cache-Control",
          /\.[0-9a-f]{16}\.(?:part-\d{2}\.bin|erofs)$/u.test(pathname)
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        );
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Length", String(stats.size));
        res.setHeader("Last-Modified", stats.mtime.toUTCString());
        res.setHeader("ETag", `W/"${String(stats.size)}-${String(stats.mtimeMs)}"`);

        const rangeHeader = req.headers["range"];
        if (rangeHeader === undefined || rangeHeader === "") {
          res.statusCode = 200;
          if (method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(file).pipe(res);
          return;
        }

        const range = parseRange(rangeHeader, stats.size);
        if (range === undefined) {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${String(stats.size)}`);
          res.setHeader("Content-Length", "0");
          res.end();
          return;
        }

        res.statusCode = 206;
        res.setHeader(
          "Content-Range",
          `bytes ${String(range.start)}-${String(range.end)}/${String(stats.size)}`,
        );
        res.setHeader("Content-Length", String(range.end - range.start + 1));
        if (method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(file, { start: range.start, end: range.end }).pipe(res);
      });
    },
  };
}
