# vite-plugin-empty-out-dir

Vite output cleanup with glob-based file preservation. Requires Vite 8.3+ and Node.js 22.12+.

## Usage

```sh
pnpm add -D vite-plugin-empty-out-dir
```

```ts
import { defineConfig } from 'vite';
import emptyOutDir from 'vite-plugin-empty-out-dir';

export default defineConfig({
  plugins: [
    emptyOutDir({
      keeps: ['uploads/**', '.well-known/**', '!uploads/**/*.tmp'],
    }),
  ],
});
```

The default export returns a Vite plugin. Options can be omitted, `undefined`, or `null`.

```ts
interface EmptyOutDirOptions {
  keeps?: readonly string[];
}
```

The `EmptyOutDirOptions` type is also exported from the package.

## Keep patterns

- Patterns match existing file paths relative to each output directory, using `/` separators on every platform.
- Globs support dotfiles, braces, and extglobs.
- A leading `!` excludes files from the keep set. Exclusions take precedence regardless of list order. With only negative patterns, all files except those exclusions are kept.
- Patterns match files and symbolic links. Use `uploads/**` to keep files inside a directory; `uploads` alone does not preserve a directory's contents. Empty directories are removed.
- With multiple outputs, the same patterns are applied relative to each output root.
- Kept files stay in place. They can still be overwritten by newly generated output or copied public files.

## Presets

The default export exposes readonly glob arrays through `emptyOutDir.presets`. The `tsc` preset preserves `**/*.tsbuildinfo` and declarations ending in `.d.ts`, `.d.mts`, or `.d.cts`, along with their `.map` files, relative to each output directory. This also covers Vue SFC outputs such as `button.vue.d.ts` and `button.vue.d.ts.map`.

```ts
emptyOutDir({ keeps: emptyOutDir.presets.tsc });

emptyOutDir({
  keeps: [...emptyOutDir.presets.tsc, 'uploads/**'],
});
```

## Cleanup behavior

The plugin cleans existing output on builds that write to disk, including watch rebuilds. It supports multiple output directories, formats, and Vite environments.

- With no keep patterns, all existing output is removed except the output-root `.git` entry.
- `build.emptyOutDir: false` does not disable cleanup. Outputs outside the project root, or equal to the project root, are also cleaned.
- `build.write: false` leaves existing output untouched. The plugin does not run in the dev server.
- The output-root `.git` entry is always preserved. Keep patterns apply independently to each output root, including nested outputs.
- Public files are copied normally unless `build.copyPublicDir` is `false`.

No manual `build.emptyOutDir` setting is required.

Third-party license notices: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
