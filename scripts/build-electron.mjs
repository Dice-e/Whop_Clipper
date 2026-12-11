import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { build as viteBuild } from 'vite';

const rootDir = process.cwd();
const outDir = path.join(rootDir, 'dist-electron');

async function main() {
  console.log('1/3 Building React frontend with Vite...');
  await viteBuild();

  fs.mkdirSync(outDir, { recursive: true });

  console.log('2/3 Bundling Electron main process and embedded server...');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'electron', 'main.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: path.join(outDir, 'main.cjs'),
    external: ['electron', 'node:sqlite', 'vite'],
    sourcemap: false,
    logLevel: 'info',
  });

  console.log('3/4 Bundling Electron preload script...');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'electron', 'preload.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: path.join(outDir, 'preload.cjs'),
    external: ['electron'],
    sourcemap: false,
    logLevel: 'info',
  });

  console.log('4/4 Bundling local MCP stdio server...');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'mcp', 'server.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: path.join(outDir, 'mcp-server.cjs'),
    external: ['node:sqlite', 'vite'],
    sourcemap: false,
    logLevel: 'info',
  });

  console.log('Electron & MCP build completed -> dist/ and dist-electron/');
}

main().catch((err) => {
  console.error('Electron build failed:', err);
  process.exit(1);
});
