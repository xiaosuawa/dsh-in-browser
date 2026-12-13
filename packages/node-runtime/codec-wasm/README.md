# codec.wasm：zstd + brotli 的流式编解码

`assets/codec.wasm` 的 C 源码与构建说明。产物是**发布物**（入库），与 `assets/rustls.wasm`
同一模式：改 ABI/参数后重跑 `pnpm --filter @dshweb/node-runtime build:codec-wasm`，把新的
sha256 一起提交。

## 为什么用 C + wasm

- gzip/deflate 已经由 `fflate` 的增量类覆盖，不需要 wasm；
- brotli 没有可用的纯 JS 增量解码器（`brotli` npm 只有整块的 `BrotliDecompressBuffer`），
  而 `content-encoding: br` 的 SSE 必须边到边解；
- zstd 的纯 Rust 实现目前要么太年轻（`zstandard` 2★、`zstdx` 0★），要么编码不完整
  （`ruzstd` 的 `CompressionLevel::Default` 直接 `unimplemented!()`，只实现了 level 1）；
- 参考实现（zstd 1.5.7 / brotli 1.1.0）一次给全：zstd 的 level/params/checksum、brotli 的
  quality/lgwin/mode，两边都是**增量**的 push 接口。

## 源码与许可

| 库                                         | 版本  | 许可                        |
| ------------------------------------------ | ----- | --------------------------- |
| [zstd](https://github.com/facebook/zstd)   | 1.5.7 | BSD-3-Clause / GPL-2.0 dual |
| [brotli](https://github.com/google/brotli) | 1.1.0 | MIT                         |

首次构建时下载到 `<repo>/.cache/codec-wasm/`（不入库）。

## 构建

需要 Zig（`cc` + wasi-libc；`zig cc --target=wasm32-wasi`）。查找顺序：

```
$ZIG → <repo>/.ci/zig/zig → <repo>/.ci/zig-npm/package/zig.exe → PATH
```

```bash
pnpm --filter @dshweb/node-runtime build:codec-wasm
```

编译参数：`-Os -mexec-model=reactor -DZSTD_LEGACY_SUPPORT=0 -DZSTD_DISABLE_ASM
-Wl,--strip-all -Wl,--gc-sections`；只编译 zstd 的 `common/compress/decompress` 与 brotli 的
`common/dec/enc`（不含字典训练、legacy、CLI）。

## ABI

模块是 **wasi reactor**：实例化后先调一次 `_initialize()`。需要注入
`wasi_snapshot_preview1.random_get`（用 `crypto.getRandomValues`）和 `proc_exit`（抛错）。

所有缓冲由 JS 通过 `dsh_alloc`/`dsh_free` 分配；C 侧不持有 JS 引用。

| 函数                                                        | 说明                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------------------- |
| `dsh_alloc(size) -> ptr` / `dsh_free(ptr)`                  | 线性内存分配                                                         |
| `zd_create() -> h` / `zd_free(h)`                           | zstd 解码流（`ZSTD_DStream`，自动支持拼接帧）                        |
| `zd_push(h, in, in_len, out, out_cap, meta) -> status`      | `ZSTD_decompressStream`，一次调用可能只吃一部分输入/只产出一部分输出 |
| `zc_create(level, checksum) -> h` / `zc_free(h)`            | zstd 编码流（`ZSTD_CStream`，`checksum` 对应 `ZSTD_c_checksumFlag`） |
| `zc_push(h, in, in_len, out, out_cap, end, meta) -> status` | `ZSTD_compressStream2`；`end=1` 时用 `ZSTD_e_end` 收尾               |
| `bd_create() -> h` / `bd_free(h)`                           | brotli 解码流                                                        |
| `bd_push(h, in, in_len, out, out_cap, meta) -> status`      | `BrotliDecoderDecompressStream`                                      |
| `be_create(quality, lgwin, mode) -> h` / `be_free(h)`       | brotli 编码流（`quality<0`/`lgwin<=0` 用默认值）                     |
| `be_push(h, in, in_len, out, out_cap, op, meta) -> status`  | `op`: 0=PROCESS, 1=FLUSH, 2=FINISH                                   |

`meta` 是 3 个 `i32`：`[status, consumed, produced]`。

`status`：`0` 需要更多输入；`1` 当前帧/流结束；`2` 输出空间不足（还有数据，继续喂/继续取）；
`-1` 解码或编码错误（zstd 的细节可用导出的 `ZSTD_getErrorName` 查）。

## 测试

`test/codec-wasm.test.mjs`：四种组合（wasm 编→wasm 解、wasm 编→宿主 `node:zlib` 解、
宿主编→wasm 解）的往返，以及分块输入的增量输出断言。
