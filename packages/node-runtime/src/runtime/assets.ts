/**
 * 运行时的可选 wasm 资产清单。
 *
 * 子进程（页面 → host-worker → `node-host-worker` 的 boot 帧）和线程（`ThreadHost` 的 init 帧）
 * 走的是两条不同的**传输**——线程本来就是另一个 Worker——但它们要的是同一份资产。把清单
 * 收敛到这里以后，新增一个 wasm 只需要改一个接口，而不是每个通道各加一遍字段。
 *
 * `Bytes` 是通道各自的字节形态：页面资产是 `SharedArrayBuffer`，线程载荷允许
 * SAB/ArrayBuffer/TypedArray，装配到 `createNodeRuntime` 时统一成 `Uint8Array`。
 */
export interface RuntimeWasmAssets<Bytes = SharedArrayBuffer> {
  /** rustls wasm；缺省时 `node:tls` 诚实不可用。 */
  readonly tlsWasm?: Bytes;
  /** zstd/brotli 的 codec wasm；缺省时 `node:zlib` 的这两个入口报平台不可用。 */
  readonly codecWasm?: Bytes;
}
