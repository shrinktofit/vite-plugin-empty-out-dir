import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createBuilder, createLogger } from 'vite';
import type { InlineConfig, Rolldown } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import emptyOutDir from 'vite-plugin-empty-out-dir';
import type { EmptyOutDirOptions } from 'vite-plugin-empty-out-dir';

const cache = fileURLToPath(new URL('../node_modules/.cache/empty-out-dir/', import.meta.url));
const fixtures: string[] = [];
const watchers: Rolldown.RolldownWatcher[] = [];

async function fixture(): Promise<string> {
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(path.join(cache, 'build-'));
  fixtures.push(root);
  await writeFile(path.join(root, 'main.js'), 'export const value = 1;');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  return root;
}

async function seed(root: string, files: Record<string, string>): Promise<void> {
  await Promise.all(Object.entries(files).map(async ([file, content]) => {
    const filename = path.join(root, file);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, content);
  }));
}

async function compile(root: string, config: InlineConfig = {}): ReturnType<typeof build> {
  return build({
    configFile: false,
    root,
    logLevel: 'silent',
    ...config,
    build: {
      minify: false,
      lib: { entry: path.join(root, 'main.js'), formats: ['es'], fileName: 'main' },
      ...config.build,
    },
  });
}

function nextBuild(watcher: Rolldown.RolldownWatcher): Promise<void> {
  const completion = Promise.withResolvers<void>();
  const listener = (event: Rolldown.RolldownWatcherEvent): void => {
    if (event.code === 'END') {
      watcher.off('event', listener);
      completion.resolve();
    } else if (event.code === 'ERROR') {
      watcher.off('event', listener);
      completion.reject(event.error);
    }
  };
  watcher.on('event', listener);
  return completion.promise;
}

afterEach(async () => {
  await Promise.all(watchers.splice(0).map((watcher) => watcher.close()));
  for (const root of fixtures.splice(0)) {
    if (path.dirname(root) !== cache.slice(0, -1)) {
      throw new Error('Refusing to remove a directory outside the fixture cache.');
    }
    await rm(root, { recursive: true, force: true });
  }
});

describe('output directory cleanup with keeps', () => {
  it.each([
    'index.d.ts',
    'index.d.mts',
    'index.d.cts',
    'button.vue.d.ts',
  ])(
    'keeps %s, declaration maps, and build info with the tsc preset', async (declaration) => {
      /// @case
      /// Output contains build info, TS/ESM/CJS/Vue declarations and maps, and stale JavaScript.
      /// @expect
      /// Root and nested declarations, maps, and build info survive; stale output is removed.
      const root = await fixture();
      await seed(root, {
        'dist/tsconfig.tsbuildinfo': 'root build info',
        'dist/cache/tsconfig.src.tsbuildinfo': 'nested build info',
        [`dist/${declaration}`]: 'root declaration',
        [`dist/${declaration}.map`]: 'root declaration map',
        [`dist/types/${declaration}`]: 'export declare const value: number;',
        [`dist/types/${declaration}.map`]: 'declaration map',
        'dist/types/old.js': 'old JavaScript',
        'dist/types/old.js.map': 'old JavaScript map',
        'dist/old.js': 'old entry',
      });
      await compile(root, { plugins: [emptyOutDir({ keeps: emptyOutDir.presets.tsc })] });
      expect(await readFile(path.join(root, 'dist/tsconfig.tsbuildinfo'), 'utf8'))
        .toBe('root build info');
      expect(await readdir(path.join(root, 'dist/cache'))).toEqual(['tsconfig.src.tsbuildinfo']);
      expect(await readFile(path.join(root, 'dist/cache/tsconfig.src.tsbuildinfo'), 'utf8'))
        .toBe('nested build info');
      expect((await readdir(path.join(root, 'dist/types'))).sort()).toEqual([
        declaration,
        `${declaration}.map`,
      ]);
      expect(await readFile(path.join(root, `dist/types/${declaration}`), 'utf8'))
        .toBe('export declare const value: number;');
      expect(await readFile(path.join(root, `dist/types/${declaration}.map`), 'utf8'))
        .toBe('declaration map');
      expect(await readFile(path.join(root, `dist/${declaration}`), 'utf8'))
        .toBe('root declaration');
      expect(await readFile(path.join(root, `dist/${declaration}.map`), 'utf8'))
        .toBe('root declaration map');
      expect(await readdir(path.join(root, 'dist'))).not.toContain('old.js');
    },
  );

  it('combines the tsc preset with custom keep and exclusion patterns', async () => {
    /// @case
    /// The caller spreads the preset, adds an asset pattern, and excludes private declarations.
    /// @expect
    /// Public declarations and custom assets remain; private declarations and stale files do not.
    const root = await fixture();
    await seed(root, {
      'dist/public.d.ts': 'public declaration',
      'dist/private.d.ts': 'private declaration',
      'dist/uploads/data.json': 'uploaded data',
      'dist/old.json': 'stale data',
    });
    await compile(root, {
      plugins: [emptyOutDir({
        keeps: [...emptyOutDir.presets.tsc, 'uploads/**', '!private.d.ts'],
      })],
    });
    expect((await readdir(path.join(root, 'dist'))).sort()).toEqual([
      'main.js',
      'public.d.ts',
      'uploads',
    ]);
    expect(await readFile(path.join(root, 'dist/public.d.ts'), 'utf8'))
      .toBe('public declaration');
    expect(await readFile(path.join(root, 'dist/uploads/data.json'), 'utf8')).toBe('uploaded data');
  });

  it.each<EmptyOutDirOptions | null | undefined>([
    undefined,
    null,
    {},
    { keeps: [] },
  ])(
    'cleans with no keep patterns when options are %j', async (options) => {
      /// @case
      /// The plugin has no keep patterns, and native cleanup is explicitly disabled.
      /// @expect
      /// Enabling the plugin still removes stale output and preserves the output-root .git.
      const root = await fixture();
      await seed(root, { 'dist/old.js': 'old', 'dist/.git/HEAD': 'head' });
      await compile(root, {
        plugins: [emptyOutDir(options)],
        build: { emptyOutDir: false },
      });
      expect((await readdir(path.join(root, 'dist'))).sort()).toEqual(['.git', 'main.js']);
    },
  );

  it('cleans an out-of-root output without keep patterns', async () => {
    /// @case
    /// The plugin is called without options and the output is outside the project root.
    /// @expect
    /// Enabling the plugin cleans stale output without requiring native emptyOutDir: true.
    const root = await fixture();
    const outside = await fixture();
    const outDir = path.join(outside, 'dist');
    await seed(outDir, { 'old.js': 'old', '.git/HEAD': 'head' });
    const logger = createLogger('silent');
    const warning = vi.spyOn(logger, 'warn');
    await compile(root, {
      plugins: [emptyOutDir()],
      customLogger: logger,
      build: { outDir },
    });
    expect((await readdir(outDir)).sort()).toEqual(['.git', 'main.js']);
    expect(warning).not.toHaveBeenCalled();
  });

  it('preserves matching files and removes stale siblings before rendering', async () => {
    /// @case
    /// A previous build contains nested files, dotfiles, and a Git directory.
    /// @expect
    /// Only kept files and .git survive cleanup, before public files are copied.
    const root = await fixture();
    await seed(root, {
      'dist/cache/data.json': 'kept',
      'dist/cache/stale.js': 'stale',
      'dist/.well-known/token': 'token',
      'dist/.git/HEAD': 'ref: refs/heads/main',
      'dist/stale/deep/old.js': 'old',
      'public/asset.txt': 'public',
    });
    await compile(root, {
      plugins: [emptyOutDir({ keeps: ['cache/*.json', '.well-known/**'] })],
    });
    expect(await readFile(path.join(root, 'dist/cache/data.json'), 'utf8')).toBe('kept');
    expect(await readFile(path.join(root, 'dist/.well-known/token'), 'utf8')).toBe('token');
    expect(await readFile(path.join(root, 'dist/.git/HEAD'), 'utf8')).toContain('refs/heads/main');
    expect(await readFile(path.join(root, 'dist/asset.txt'), 'utf8')).toBe('public');
    expect(await readdir(path.join(root, 'dist/cache'))).toEqual(['data.json']);
    expect(await readdir(path.join(root, 'dist'))).not.toContain('stale');
  });

  it('uses Vite glob syntax, negative patterns, and root-relative file paths', async () => {
    /// @case
    /// Keep patterns contain braces, extglobs, a ./ prefix, and a negative pattern.
    /// @expect
    /// Matching files including dotfiles remain; exclusions and directory-only matches do not.
    const root = await fixture();
    await seed(root, {
      'dist/cache/one.json': 'one',
      'dist/cache/two.txt': 'two',
      'dist/cache/.hidden.json': 'hidden',
      'dist/cache/drop.json': 'drop',
      'dist/top.txt': 'top',
      'dist/names/a.keep': 'a',
      'dist/names/b.keep': 'b',
      'dist/names/c.keep': 'c',
      'dist/directory/file.txt': 'directory',
    });
    await compile(root, {
      plugins: [emptyOutDir({
        keeps: [
          'cache/*.{json,txt}',
          './top.txt',
          'names/@(a|b).keep',
          'directory',
          '!cache/drop.json',
        ],
      })],
    });
    expect((await readdir(path.join(root, 'dist/cache'))).sort()).toEqual([
      '.hidden.json',
      'one.json',
      'two.txt',
    ]);
    expect((await readdir(path.join(root, 'dist/names'))).sort()).toEqual(['a.keep', 'b.keep']);
    expect(await readFile(path.join(root, 'dist/top.txt'), 'utf8')).toBe('top');
    expect(await readdir(path.join(root, 'dist'))).not.toContain('directory');
  });

  it('supports a keep list consisting only of negative patterns', async () => {
    /// @case
    /// The only keep pattern excludes temporary files.
    /// @expect
    /// Every other file is retained and temporary files are removed.
    const root = await fixture();
    await seed(root, { 'dist/cache/data.json': 'kept', 'dist/cache/old.tmp': 'old' });
    await compile(root, { plugins: [emptyOutDir({ keeps: ['!**/*.tmp'] })] });
    expect(await readdir(path.join(root, 'dist/cache'))).toEqual(['data.json']);
  });

  it('keeps file metadata and removes empty unkept directories', async () => {
    /// @case
    /// A kept file has an old modification time alongside an empty stale directory.
    /// @expect
    /// Cleanup leaves the kept file untouched and removes the empty directory.
    const root = await fixture();
    await seed(root, { 'dist/data.json': 'kept' });
    await mkdir(path.join(root, 'dist/empty/deep'), { recursive: true });
    const filename = path.join(root, 'dist/data.json');
    const timestamp = new Date('2000-01-01T00:00:00Z');
    await utimes(filename, timestamp, timestamp);
    const before = await stat(filename);
    await compile(root, { plugins: [emptyOutDir({ keeps: ['data.json'] })] });
    const after = await stat(filename);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(await readdir(path.join(root, 'dist'))).not.toContain('empty');
  });

  it('allows new output and public files to overwrite kept files', async () => {
    /// @case
    /// Kept paths collide with the new entry and a file in publicDir.
    /// @expect
    /// keeps affects cleanup only; Vite still writes both new files normally.
    const root = await fixture();
    await seed(root, {
      'dist/main.js': 'old entry',
      'dist/data.json': 'old public file',
      'public/data.json': 'new public file',
    });
    await compile(root, { plugins: [emptyOutDir({ keeps: ['**/*'] })] });
    expect(await readFile(path.join(root, 'dist/main.js'), 'utf8')).not.toBe('old entry');
    expect(await readFile(path.join(root, 'dist/data.json'), 'utf8')).toBe('new public file');
  });

  it('does not copy public files when copyPublicDir is false', async () => {
    /// @case
    /// publicDir contains a file, and copying publicDir is disabled.
    /// @expect
    /// The kept file remains but the public file is absent from output.
    const root = await fixture();
    await seed(root, { 'dist/keep.txt': 'kept', 'public/public.txt': 'public' });
    await compile(root, {
      plugins: [emptyOutDir({ keeps: ['keep.txt'] })],
      build: { copyPublicDir: false },
    });
    expect((await readdir(path.join(root, 'dist'))).sort()).toEqual(['keep.txt', 'main.js']);
  });

  it('cleans with keeps even when native emptyOutDir is false', async () => {
    /// @case
    /// Native cleanup is explicitly disabled and the plugin has a keep pattern.
    /// @expect
    /// The plugin removes nonmatching old output and preserves the kept file.
    const root = await fixture();
    await seed(root, { 'dist/old.js': 'old', 'dist/keep.json': 'kept' });
    await compile(root, {
      plugins: [emptyOutDir({ keeps: ['keep.json'] })],
      build: { emptyOutDir: false },
    });
    expect((await readdir(path.join(root, 'dist'))).sort()).toEqual(['keep.json', 'main.js']);
    expect(await readFile(path.join(root, 'dist/keep.json'), 'utf8')).toBe('kept');
  });

  it.each([undefined, false, true])('cleans external output with setting %s', async (enabled) => {
    /// @case
    /// outDir is outside the project root, with any native cleanup setting.
    /// @expect
    /// The plugin cleans stale files, preserves keeps, and does not emit the native skip warning.
    const root = await fixture();
    const outside = await fixture();
    const outDir = path.join(outside, 'dist');
    await seed(outDir, { 'keep.json': 'kept', 'old.js': 'old' });
    const logger = createLogger('silent');
    const warning = vi.spyOn(logger, 'warn');
    await compile(root, {
      customLogger: logger,
      plugins: [emptyOutDir({ keeps: ['keep.json'] })],
      build: { outDir, emptyOutDir: enabled },
    });
    expect(await readFile(path.join(outDir, 'keep.json'), 'utf8')).toBe('kept');
    expect((await readdir(outDir)).sort()).toEqual(['keep.json', 'main.js']);
    expect(warning).not.toHaveBeenCalled();
  });

  it('cleans output equal to root while preserving matching files', async () => {
    /// @case
    /// The output directory is the project root itself.
    /// @expect
    /// The plugin cleans stale output while retaining source files matched by keeps.
    const root = await fixture();
    await seed(root, { 'old.txt': 'old' });
    await compile(root, {
      plugins: [emptyOutDir({ keeps: ['main.js', 'package.json'] })],
      build: {
        outDir: '.',
        rolldownOptions: { output: { entryFileNames: 'entry.js' } },
      },
    });
    expect((await readdir(root)).sort()).toEqual(['entry.js', 'main.js', 'package.json']);
    expect(await readFile(path.join(root, 'main.js'), 'utf8')).toBe('export const value = 1;');
  });

  it('does not clean or copy publicDir when write is false', async () => {
    /// @case
    /// Vite generates the bundle in memory with existing files in outDir.
    /// @expect
    /// Output files are untouched and public files are not copied.
    const root = await fixture();
    await seed(root, { 'dist/old.js': 'old', 'public/public.txt': 'public' });
    await compile(root, {
      plugins: [emptyOutDir({ keeps: ['keep.json'] })],
      build: { write: false },
    });
    expect(await readdir(path.join(root, 'dist'))).toEqual(['old.js']);
  });

  it('leaves old output intact when compilation fails before rendering', async () => {
    /// @case
    /// The source contains a syntax error before output rendering can begin.
    /// @expect
    /// The failed build does not clean existing files.
    const root = await fixture();
    await seed(root, { 'dist/old.js': 'old', 'main.js': 'export const = ;' });
    await expect(compile(root, {
      plugins: [emptyOutDir({ keeps: ['keep.json'] })],
    })).rejects.toThrow();
    expect(await readdir(path.join(root, 'dist'))).toEqual(['old.js']);
  });

  it('builds when the output directory does not exist', async () => {
    /// @case
    /// There is no previous output directory to clean.
    /// @expect
    /// Vite creates output normally without a filesystem error.
    const root = await fixture();
    await compile(root, { plugins: [emptyOutDir({ keeps: ['cache/**'] })] });
    expect(await readdir(path.join(root, 'dist'))).toEqual(['main.js']);
  });

  it('cleans every output once and preserves nested output roots', async () => {
    /// @case
    /// Three formats share two output directories, one nested several levels inside the other.
    /// @expect
    /// Each output retains its relative keep files and .git, and earlier formats survive.
    const root = await fixture();
    await seed(root, {
      'dist/keep.json': 'outer',
      'dist/old.js': 'old',
      'dist/.git/HEAD': 'outer head',
      'dist/bridge/old.js': 'old',
      'dist/bridge/inner/keep.json': 'inner',
      'dist/bridge/inner/old.js': 'old',
      'dist/bridge/inner/.git/HEAD': 'inner head',
    });
    await compile(root, {
      plugins: [emptyOutDir({ keeps: ['keep.json'] })],
      build: {
        rolldownOptions: {
          output: [
            { dir: path.join(root, 'dist'), format: 'es', entryFileNames: 'entry.js' },
            {
              dir: path.join(root, 'dist/bridge/inner'),
              format: 'cjs',
              entryFileNames: 'entry.cjs',
            },
            { dir: path.join(root, 'dist'), format: 'cjs', entryFileNames: 'entry.cjs' },
          ],
        },
      },
    });
    expect((await readdir(path.join(root, 'dist'))).sort()).toEqual([
      '.git',
      'bridge',
      'entry.cjs',
      'entry.js',
      'keep.json',
    ]);
    expect(await readdir(path.join(root, 'dist/bridge'))).toEqual(['inner']);
    expect((await readdir(path.join(root, 'dist/bridge/inner'))).sort()).toEqual([
      '.git',
      'entry.cjs',
      'keep.json',
    ]);
    expect(await readFile(path.join(root, 'dist/bridge/inner/keep.json'), 'utf8')).toBe('inner');
  });

  it.each([false, true])('keeps nested publicDir copy order with plugin %s', async (enabled) => {
    /// @case
    /// Copying publicDir into the outer output creates a file inside the inner output.
    /// @expect
    /// The inner cleanup removes that file before copying its own public files.
    const root = await fixture();
    await seed(root, { 'public/inner/transient.txt': 'outer copy' });
    await compile(root, {
      plugins: enabled ? [emptyOutDir({ keeps: ['keep.json'] })] : [],
      build: {
        rolldownOptions: {
          output: [
            { dir: path.join(root, 'dist'), format: 'es', entryFileNames: 'entry.js' },
            { dir: path.join(root, 'dist/inner'), format: 'cjs', entryFileNames: 'entry.cjs' },
          ],
        },
      },
    });
    expect((await readdir(path.join(root, 'dist/inner'))).sort()).toEqual([
      'entry.cjs',
      'inner',
    ]);
    expect(await readFile(path.join(root, 'dist/inner/inner/transient.txt'), 'utf8'))
      .toBe('outer copy');
  });

  it('matches the native publicDir overlap warning and copying behavior', async () => {
    /// @case
    /// outDir is inside publicDir, and both native and filtered cleanup are run.
    /// @expect
    /// Both builds warn identically, copy the asset, and avoid copying outDir into itself.
    const root = await fixture();
    const warnings: string[] = [];
    for (const plugins of [[], [emptyOutDir({ keeps: ['keep.json'] })]]) {
      await seed(root, { 'public/asset.txt': 'public', 'public/dist/old.js': 'old' });
      const logger = createLogger('silent');
      const warning = vi.spyOn(logger, 'warn');
      await compile(root, {
        plugins,
        customLogger: logger,
        build: { outDir: 'public/dist' },
      });
      expect(warning).toHaveBeenCalledOnce();
      warnings.push(warning.mock.calls[0][0]);
      expect((await readdir(path.join(root, 'public/dist'))).sort()).toEqual([
        'asset.txt',
        'main.js',
      ]);
    }
    expect(warnings[1]).toBe(warnings[0]);
    expect(warnings[0]).toContain('are not separate folders');
  });

  it('cleans all outputs even when one is outside root', async () => {
    /// @case
    /// A single build has an in-root output and an out-of-root output.
    /// @expect
    /// The plugin cleans both outputs and applies keeps relative to each output root.
    const root = await fixture();
    const outside = await fixture();
    await seed(root, { 'dist/old.js': 'inside', 'dist/keep.json': 'kept inside' });
    await seed(outside, { 'dist/old.js': 'outside', 'dist/keep.json': 'kept outside' });
    await compile(root, {
      plugins: [emptyOutDir({ keeps: ['keep.json'] })],
      build: {
        rolldownOptions: {
          output: [
            { dir: path.join(root, 'dist'), format: 'es', entryFileNames: 'entry.js' },
            { dir: path.join(outside, 'dist'), format: 'cjs', entryFileNames: 'entry.cjs' },
          ],
        },
      },
    });
    expect((await readdir(path.join(root, 'dist'))).sort()).toEqual(['entry.js', 'keep.json']);
    expect((await readdir(path.join(outside, 'dist'))).sort()).toEqual(['entry.cjs', 'keep.json']);
    expect(await readFile(path.join(root, 'dist/keep.json'), 'utf8')).toBe('kept inside');
    expect(await readFile(path.join(outside, 'dist/keep.json'), 'utf8')).toBe('kept outside');
  });

  it('does not automatically protect .git below the output root', async () => {
    /// @case
    /// There is a Git directory in a stale ordinary subdirectory.
    /// @expect
    /// Only the output-root .git has Vite's implicit protection.
    const root = await fixture();
    await seed(root, { 'dist/stale/.git/HEAD': 'head' });
    await compile(root, { plugins: [emptyOutDir({ keeps: ['keep.json'] })] });
    expect(await readdir(path.join(root, 'dist'))).toEqual(['main.js']);
  });

  it('does not follow directory symlinks while cleaning', async () => {
    /// @case
    /// Output has kept and unkept links to external data and a link back to itself.
    /// @expect
    /// Kept links survive, unkept links are unlinked, and link targets are untouched.
    const root = await fixture();
    await seed(root, { 'shared/data.json': 'external' });
    const outDir = path.join(root, 'dist');
    await mkdir(outDir);
    await symlink(path.join(root, 'shared'), path.join(outDir, 'kept-link'), 'junction');
    await symlink(path.join(root, 'shared'), path.join(outDir, 'old-link'), 'junction');
    await symlink(outDir, path.join(outDir, 'cycle'), 'junction');
    await compile(root, { plugins: [emptyOutDir({ keeps: ['kept-link'] })] });
    expect((await readdir(outDir)).sort()).toEqual(['kept-link', 'main.js']);
    expect((await lstat(path.join(outDir, 'kept-link'))).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(root, 'shared/data.json'), 'utf8')).toBe('external');
  });

  it('keeps cleanup state separate for client and server environments', async () => {
    /// @case
    /// A Vite builder builds client and server environments with the same plugin instance.
    /// @expect
    /// Both environments independently clean stale files and retain their own keep files.
    const root = await fixture();
    await seed(root, {
      'dist/client/keep.json': 'client',
      'dist/client/old.js': 'old',
      'dist/server/keep.json': 'server',
      'dist/server/old.js': 'old',
    });
    const builder = await createBuilder({
      configFile: false,
      root,
      logLevel: 'silent',
      plugins: [emptyOutDir({ keeps: ['keep.json'] })],
      build: {
        minify: false,
        lib: { entry: path.join(root, 'main.js'), formats: ['es'], fileName: 'main' },
      },
      environments: {
        client: { build: { outDir: 'dist/client' } },
        ssr: { consumer: 'server', build: { outDir: 'dist/server', emptyOutDir: false } },
      },
    });
    await builder.build(builder.environments.client);
    await builder.build(builder.environments.ssr);
    expect((await readdir(path.join(root, 'dist/client'))).sort()).toEqual([
      'keep.json',
      'main.js',
    ]);
    expect((await readdir(path.join(root, 'dist/server'))).sort()).toEqual([
      'keep.json',
      'main.js',
    ]);
  });

  it('rechecks keep matches on every watch rebuild', async () => {
    /// @case
    /// New kept and stale files appear between the initial build and a source-triggered rebuild.
    /// @expect
    /// Both kept files survive, stale files disappear, and all output formats remain.
    const root = await fixture();
    await seed(root, { 'dist/cache/first.json': 'first', 'dist/old.js': 'old' });
    const watcher = await compile(root, {
      plugins: [emptyOutDir({ keeps: ['cache/**'] })],
      build: {
        watch: {},
        rolldownOptions: {
          output: [
            { format: 'es', entryFileNames: 'entry.js' },
            { format: 'cjs', entryFileNames: 'entry.cjs' },
          ],
        },
      },
    });
    if (!('on' in watcher)) {
      throw new Error('Expected Vite to return a build watcher.');
    }
    watchers.push(watcher);
    await nextBuild(watcher);
    await seed(root, { 'dist/cache/second.json': 'second', 'dist/old.js': 'old again' });
    const rebuilt = nextBuild(watcher);
    await writeFile(path.join(root, 'main.js'), 'export const value = 2;');
    await rebuilt;
    expect((await readdir(path.join(root, 'dist/cache'))).sort()).toEqual([
      'first.json',
      'second.json',
    ]);
    expect((await readdir(path.join(root, 'dist'))).sort()).toEqual([
      'cache',
      'entry.cjs',
      'entry.js',
    ]);
    expect(await readFile(path.join(root, 'dist/entry.js'), 'utf8')).toContain('2');
  }, 20_000);
});
