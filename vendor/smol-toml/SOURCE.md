# smol-toml

`index.cjs` is `dist/index.cjs` from the `smol-toml@1.6.0` npm tarball, with an optional `parse` `onStatement(start, end, table)` callback. It reports statement offsets before the line ending and, for headers, the decoded path and array-table flag. Parsing without the callback is unchanged. `LICENSE` is from the same archive (BSD-3-Clause).

- Archive: `https://registry.npmjs.org/smol-toml/-/smol-toml-1.6.0.tgz`
- npm integrity: `sha512-4zemZi0HvTnYwLfrpk/CF9LOd9Lt87kAt50GnqhMpyF9U3poDAP2+iukq2bZsO/ufegbYehBkqINbsWxj4l4cw==`

Used to validate Codex MCP configuration edits; the proxy does not install it at runtime.
