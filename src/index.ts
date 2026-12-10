import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import colors from 'picocolors';
import { createFilter, normalizePath } from 'vite';
import type { Plugin } from 'vite';

export interface EmptyOutDirOptions {
  /** Globs matching files relative to each output directory, using `/` separators. */
  keeps?: readonly string[];
}

// Output preparation follows Vite's prepareOutDir and copyDir implementations.
// See THIRD-PARTY-NOTICES.md for the upstream license.
function withTrailingSlash(directory: string): string {
  return directory.endsWith('/') ? directory : `${directory}/`;
}

function copyDirectory(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const file of readdirSync(source)) {
    const sourceFile = path.resolve(source, file);
    if (sourceFile === destination) {
      continue;
    }
    const destinationFile = path.resolve(destination, file);
    if (statSync(sourceFile).isDirectory()) {
      copyDirectory(sourceFile, destinationFile);
    } else {
      copyFileSync(sourceFile, destinationFile);
    }
  }
}

/** Scan once, then remove unkept subtrees at their highest removable ancestor. */
function emptyDirectory(
  directory: string,
  relativeDirectory: string,
  keeps: (file: string) => boolean,
  skippedDirectories: ReadonlySet<string>,
): boolean {
  let retained = false;
  const removals: string[] = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    const relativeFile = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
    if (skippedDirectories.has(filename)) {
      retained = true;
    } else if (entry.isDirectory()
      ? emptyDirectory(filename, relativeFile, keeps, skippedDirectories)
      : keeps(relativeFile)) {
      retained = true;
    } else {
      removals.push(filename);
    }
  }

  // A fully unkept directory is removed by its parent in one recursive operation.
  if (retained || relativeDirectory === '') {
    for (const filename of removals) {
      rmSync(filename, { recursive: true, force: true });
    }
  }
  return retained;
}

export default function emptyOutDir(options?: EmptyOutDirOptions | null): Plugin {
  const plugin: Plugin = {
    name: 'vite-plugin-empty-out-dir',
    apply: 'build',
    enforce: 'pre',
  };
  if (!options?.keeps?.length) {
    return {
      ...plugin,
      applyToEnvironment(environment) {
        // Enabling the plugin requests cleanup, including out-of-root outputs.
        environment.config.build.emptyOutDir = true;
        return true;
      },
    };
  }

  const includes: string[] = [];
  const excludes: string[] = [];
  for (const pattern of options.keeps) {
    if (pattern.startsWith('!')) {
      excludes.push(pattern.slice(1));
    } else {
      includes.push(pattern);
    }
  }
  const keeps = createFilter(includes, excludes, { resolve: false });

  return {
    ...plugin,
    applyToEnvironment(environment) {
      const { root, build, publicDir } = environment.config;
      if (!build.write) {
        return false;
      }
      const defaultDirectory = path.resolve(root, build.outDir);
      const output = build.rolldownOptions.output;
      const outDirs = new Set(output
        ? (Array.isArray(output) ? output : [output]).map(({ dir }) => (
          dir ? path.resolve(root, dir) : defaultDirectory
        ))
        : [defaultDirectory]);
      // Take over both operations to preserve Vite's per-output clean/copy order.
      const copyPublicDir = build.copyPublicDir;
      build.emptyOutDir = false;
      build.copyPublicDir = false;
      let rendered = false;
      return {
        name: plugin.name,
        watchChange() {
          rendered = false;
        },
        renderStart: {
          order: 'pre',
          handler() {
            if (rendered) {
              return;
            }
            rendered = true;
            for (const outDir of outDirs) {
              if (existsSync(outDir)) {
                const skippedDirectories = new Set([path.join(outDir, '.git')]);
                for (const otherOutDir of outDirs) {
                  const relative = path.relative(outDir, otherOutDir);
                  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
                    skippedDirectories.add(otherOutDir);
                  }
                }
                emptyDirectory(outDir, '', keeps, skippedDirectories);
              }
              if (copyPublicDir && publicDir && existsSync(publicDir)) {
                const outputPath = normalizePath(outDir);
                const publicPath = normalizePath(publicDir);
                if (outputPath === publicPath
                  || outputPath.startsWith(withTrailingSlash(publicPath))
                  || publicPath.startsWith(withTrailingSlash(outputPath))) {
                  environment.logger.warn(colors.yellow(
                    `\n${colors.bold('(!)')} The public directory feature may not work correctly. `
                    + `outDir ${colors.white(colors.dim(outDir))} and `
                    + `publicDir ${colors.white(colors.dim(publicDir))} are not separate folders.\n`,
                  ));
                }
                copyDirectory(publicDir, outDir);
              }
            }
          },
        },
      };
    },
  };
}

emptyOutDir.presets = {
  tsc: [
    '**/*.tsbuildinfo',
    '**/*.d.ts',
    '**/*.d.ts.map',
    '**/*.d.mts',
    '**/*.d.mts.map',
    '**/*.d.cts',
    '**/*.d.cts.map',
  ],
} as const;
