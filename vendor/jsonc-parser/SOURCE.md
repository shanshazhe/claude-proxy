# jsonc-parser 来源

- 上游：Microsoft `jsonc-parser@3.3.1`（MIT，见 `LICENSE.md`）。
- npm tarball：`https://registry.npmjs.org/jsonc-parser/-/jsonc-parser-3.3.1.tgz`。
- tarball integrity：`sha512-HUgH65KyejrUFPvHFPbqOY0rsFip3Bo5wb4ngvdi1EpCYWUQDC5V+Y7mZws+DLkr4M//zQJoanu1SP+87Dv1oQ==`。
- 仅供 OpenCode 配置读取和定位边界；打包以免在代理安装或启用时运行 npm。
- `index.cjs` 的 SHA-256：`971c3695ed81dda69508582ce1266154913678a82dbefd7ccaa50da01ccc2710`。

复现：解包 npm tarball，将入口中的路径指向解包后的 `package/lib/esm/main.js`，用 esbuild `0.28.2` 构建：

```js
export { createScanner, getNodeValue, parseTree } from "../extracted/package/lib/esm/main.js";
```

```sh
npm exec --yes --ignore-scripts --package esbuild@0.28.2 -- \
  esbuild <entry.mjs> --bundle --format=cjs --platform=node --minify --legal-comments=none --outfile=index.cjs
```
