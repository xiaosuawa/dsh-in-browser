/**
 * 页面控制面的数据形状与纯函数。
 *
 * 设置表单与抢救面板（`packages/app/src/rescue/`）都要用同一套草稿/校验逻辑，所以实现
 * 搬到了共享包 `@dshweb/page-config`；这里只是保持插件内部 import 路径不变的再导出。
 */
export * from "@dshweb/page-config";
