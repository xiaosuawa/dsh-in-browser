declare module "virtual:runtime-assets" {
  export interface RuntimeAssetPart {
    /** 分片的静态 URL（带内容 hash）。 */
    readonly path: string;
    /** 这一片的字节数。 */
    readonly bytes: number;
    /** 这一片在完整资产里的起始偏移。 */
    readonly offset: number;
  }

  export interface RuntimeAssetEntry {
    /** 逻辑文件名；分片时它不落盘（只用于日志/报错）。 */
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    /** 超过单个静态文件上限的资产会分片发布。 */
    readonly parts?: readonly RuntimeAssetPart[];
  }

  export interface RuntimeAssets {
    readonly tlsWasm: RuntimeAssetEntry;
    /** zstd + brotli 的 C 参考实现（`assets/codec.wasm`）。 */
    readonly codecWasm: RuntimeAssetEntry;
    readonly index: RuntimeAssetEntry;
    readonly nodeLib: RuntimeAssetEntry;
    readonly nodeLibGz: RuntimeAssetEntry;
    readonly dshIndex: RuntimeAssetEntry;
    /** `/opt/dsh` 的只读 erofs（单文件；VM Worker 按 Range 懒读）。 */
    readonly dshErofs: RuntimeAssetEntry;
    readonly distro: RuntimeAssetEntry;
  }

  export const BUILD_ID: string;
  export const RUNTIME_ASSETS: RuntimeAssets;
  const assets: RuntimeAssets;
  export default assets;
}
