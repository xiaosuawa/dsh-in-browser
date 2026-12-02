/**
 * 源码里的**字面量依赖**扫描（只给模块预取用，不是解析器）。
 *
 * 预取是纯启发式：猜多了只是白读一个不存在的路径，猜少了等价于没预取，**猜错不会改变
 * 任何加载语义**（真正的解析仍然走 `ModuleLoader.resolve()`）。所以这里用一遍正则而不是
 * acorn：运行期解析每个模块约 100 ms/MiB，正则一遍约 0.1 ms/MiB，差三个数量级。
 *
 * 认的形式：
 *   - `require('x')` / `require("x")`，以及构建期降级后的 `__dshweb_require('x')`；
 *   - `import … from 'x'`、`export … from 'x'`（统一按 `from` 匹配）；
 *   - `import 'x'`（无绑定的副作用导入）；
 *   - `import('x')`、`` import(`x`) ``（无插值的模板字面量），以及降级后的 `__dynamicImport(…)`。
 *
 * 已知边界（都不会破坏语义）：注释/字符串里出现的 `require('x')` 会被当成依赖（多读一次）；
 * 计算出来的说明符（`require(name)`）扫不到（少读一次）。
 */

/** 单次扫描最多认多少条说明符：病态文件不应该让预取把路径表撑爆。 */
const MAX_SPECIFIERS = 256;

/**
 * 说明符长度上限：Node 的模块名远小于这个数，超过它说明命中的是源码里的长字符串（
 * 例如内联的 base64），当成依赖去读只会浪费一个 `readv` 槽位。
 */
const MAX_SPECIFIER_BYTES = 512;

/** `require('x')` / `__dshweb_require('x')`：group 2 是说明符。 */
const REQUIRE_CALL = /\b(?:__dshweb_require|require)\s*\(\s*(['"])([^'"\n]{1,512})\1\s*\)/gu;
/** `from 'x'`：同时覆盖 `import … from` 与 `export … from`。 */
const FROM_CLAUSE = /\bfrom\s*(['"])([^'"\n]{1,512})\1/gu;
/** `import 'x'`（副作用导入）；`import(` 由下面两条处理，这里不会重复命中。 */
const SIDE_EFFECT_IMPORT = /\bimport\s*(['"])([^'"\n]{1,512})\1/gu;
/** `import('x')` / `__dynamicImport('x')`：group 2。 */
const DYNAMIC_IMPORT = /\b(?:__dynamicImport|import)\s*\(\s*(['"])([^'"\n]{1,512})\1\s*\)/gu;
/** `import(\`x\`)` / `__dynamicImport(\`x\`)`：无插值的模板字面量，group 1。 */
const DYNAMIC_IMPORT_TEMPLATE = /\b(?:__dynamicImport|import)\s*\(\s*`([^`$\n]{1,512})`\s*\)/gu;

const QUOTED_PATTERNS = [REQUIRE_CALL, FROM_CLAUSE, SIDE_EFFECT_IMPORT, DYNAMIC_IMPORT] as const;

/**
 * 扫描源码里的字面量说明符（去重、保序、有上限）。
 *
 * 调用方负责过滤内建模块/相对路径（见 `ModuleLoader` 的 `isBareSpecifier`）。
 */
export function scanLiteralDependencies(source: string): readonly string[] {
  if (source.length === 0) return [];
  const found = new Set<string>();
  const add = (value: string | undefined): boolean => {
    if (value === undefined || value === "" || value.length > MAX_SPECIFIER_BYTES) return false;
    found.add(value);
    return found.size >= MAX_SPECIFIERS;
  };
  for (const pattern of QUOTED_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
      if (add(match[2])) return [...found];
    }
  }
  DYNAMIC_IMPORT_TEMPLATE.lastIndex = 0;
  for (
    let match = DYNAMIC_IMPORT_TEMPLATE.exec(source);
    match !== null;
    match = DYNAMIC_IMPORT_TEMPLATE.exec(source)
  ) {
    if (add(match[1])) return [...found];
  }
  return [...found];
}
