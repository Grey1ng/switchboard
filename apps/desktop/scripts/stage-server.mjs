import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..', '..');
const stagedDir = path.join(desktopDir, '.staged');

const serverPkgDir = path.join(repoRoot, 'apps', 'server');
const serverDistCli = path.join(serverPkgDir, 'dist', 'cli.js');
const webDistDir = path.join(repoRoot, 'apps', 'web', 'dist');
const desktopIconsDir = path.join(repoRoot, 'docs', 'brand', 'exports', 'desktop');

const REQUIRED_ICONS = [
  'switchboard.ico',
  'switchboard-app-icon-256.png',
  'tray-dark.ico',
  'tray-light.ico',
];

function assertExists(targetPath, hint) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Missing required artifact: ${targetPath}\n${hint}`);
  }
}

function runChecked(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    windowsHide: true,
    ...options,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Command failed (exit ${String(result.status)}): ${command} ${args.join(' ')}`);
  }
}

/**
 * Recursively copies src to dst while materializing every symlink/junction into
 * real files/directories so Windows extraResources packaging has zero dangling links.
 */
function copyMaterialized(src, dst, options = {}, visitedRealDirs = new Set()) {
  const { skipDirNames = new Set() } = options;
  const realSrc = fs.realpathSync(src);
  const stat = fs.statSync(realSrc);

  if (stat.isDirectory()) {
    const key = process.platform === 'win32' ? realSrc.toLowerCase() : realSrc;
    if (visitedRealDirs.has(key)) {
      return;
    }
    const nextVisited = new Set(visitedRealDirs);
    nextVisited.add(key);
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(realSrc, { withFileTypes: true })) {
      if (skipDirNames.has(entry.name)) {
        continue;
      }
      copyMaterialized(
        path.join(realSrc, entry.name),
        path.join(dst, entry.name),
        options,
        nextVisited,
      );
    }
    return;
  }

  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(realSrc, dst);
}

/**
 * Resolves a package directory by walking upward from `fromDir` through node_modules,
 * bypassing package.json `exports` restrictions (safe for all ESM/CJS packages).
 */
function resolvePackageDir(pkgName, fromDir) {
  let cursor = path.resolve(fromDir);
  while (true) {
    const candidate = path.join(cursor, 'node_modules', ...pkgName.split('/'));
    const pkgJson = path.join(candidate, 'package.json');
    if (fs.existsSync(pkgJson)) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return null;
    }
    cursor = parent;
  }
}

/**
 * Copies the production runtime dependency closure of `@switchboard/server` into
 * `stagedServerAppDir` without touching root workspace pnpm state or rebuilding native addons.
 */
function stageServerRuntimeClosure(stagedServerAppDir) {
  fs.mkdirSync(stagedServerAppDir, { recursive: true });
  fs.copyFileSync(
    path.join(serverPkgDir, 'package.json'),
    path.join(stagedServerAppDir, 'package.json'),
  );
  copyMaterialized(path.join(serverPkgDir, 'dist'), path.join(stagedServerAppDir, 'dist'));

  const stagedNodeModules = path.join(stagedServerAppDir, 'node_modules');
  fs.mkdirSync(stagedNodeModules, { recursive: true });

  const rootPkgJson = JSON.parse(
    fs.readFileSync(path.join(serverPkgDir, 'package.json'), 'utf8'),
  );

  // Queue entries: { pkgName, fromDir, optional }
  const queue = [];
  const enqueueDeps = (pkgJson, fromDir) => {
    for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
      queue.push({ pkgName: depName, fromDir, optional: false });
    }
    for (const depName of Object.keys(pkgJson.optionalDependencies ?? {})) {
      queue.push({ pkgName: depName, fromDir, optional: true });
    }
  };
  enqueueDeps(rootPkgJson, serverPkgDir);

  const visitedPkgKeys = new Set();
  const stagedTopLevel = new Map(); // pkgName -> realDir

  while (queue.length > 0) {
    const item = queue.shift();
    const realPkgDir = resolvePackageDir(item.pkgName, item.fromDir);
    if (!realPkgDir) {
      if (item.optional) continue;
      throw new Error(
        `Unable to resolve production dependency "${item.pkgName}" from ${item.fromDir}`,
      );
    }

    const visitKey = `${item.pkgName}::${process.platform === 'win32' ? realPkgDir.toLowerCase() : realPkgDir}`;
    if (visitedPkgKeys.has(visitKey)) {
      continue;
    }
    visitedPkgKeys.add(visitKey);

    const depPkgJson = JSON.parse(
      fs.readFileSync(path.join(realPkgDir, 'package.json'), 'utf8'),
    );

    const existingTop = stagedTopLevel.get(item.pkgName);
    let targetDir;
    if (!existingTop) {
      stagedTopLevel.set(item.pkgName, realPkgDir);
      targetDir = path.join(stagedNodeModules, ...item.pkgName.split('/'));
    } else if (existingTop.toLowerCase() === realPkgDir.toLowerCase()) {
      continue;
    } else {
      // Rare nested version conflict: place under parent's staged node_modules if possible
      const parentName = JSON.parse(
        fs.readFileSync(path.join(item.fromDir, 'package.json'), 'utf8'),
      ).name;
      targetDir = path.join(
        stagedNodeModules,
        ...parentName.split('/'),
        'node_modules',
        ...item.pkgName.split('/'),
      );
    }

    const isWorkspacePackage = realPkgDir
      .toLowerCase()
      .startsWith(path.join(repoRoot, 'packages').toLowerCase());

    if (isWorkspacePackage) {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(path.join(realPkgDir, 'package.json'), path.join(targetDir, 'package.json'));
      const distSrc = path.join(realPkgDir, 'dist');
      assertExists(distSrc, `Workspace package ${item.pkgName} dist/ is missing.`);
      copyMaterialized(distSrc, path.join(targetDir, 'dist'));
    } else {
      copyMaterialized(realPkgDir, targetDir, {
        skipDirNames: new Set(['node_modules', '.git']),
      });
    }

    enqueueDeps(depPkgJson, realPkgDir);
  }

  console.log(
    `[stage] Materialized ${stagedTopLevel.size} production packages: ${[...stagedTopLevel.keys()].sort().join(', ')}`,
  );
}

function findRemainingSymlinks(rootDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const lstat = fs.lstatSync(fullPath);
      if (lstat.isSymbolicLink()) {
        found.push(fullPath);
        continue;
      }
      if (lstat.isDirectory()) {
        walk(fullPath);
      }
    }
  };
  walk(rootDir);
  return found;
}

function main() {
  console.log('[stage] Validating build outputs...');
  assertExists(serverDistCli, 'Please run `pnpm -r build` first.');
  assertExists(path.join(webDistDir, 'index.html'), 'Please run `pnpm -r build` first.');
  for (const iconName of REQUIRED_ICONS) {
    assertExists(path.join(desktopIconsDir, iconName), 'Brand desktop icons are missing.');
  }

  console.log('[stage] Cleaning apps/desktop/.staged ...');
  fs.rmSync(stagedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(stagedDir, { recursive: true });

  // 1. Stage portable Node 24 runtime matching exact host ABI (zero node-pty rebuild!)
  const stagedNodeDir = path.join(stagedDir, 'node');
  const stagedNodeBin = path.join(
    stagedNodeDir,
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  fs.mkdirSync(stagedNodeDir, { recursive: true });
  fs.copyFileSync(process.execPath, stagedNodeBin);
  console.log(`[stage] Copied portable Node runtime (${process.version}) -> ${stagedNodeBin}`);

  // 2. Stage built web SPA assets
  const stagedWebDir = path.join(stagedDir, 'web');
  copyMaterialized(webDistDir, stagedWebDir);
  console.log(`[stage] Copied web dist -> ${stagedWebDir}`);

  // 3. Stage brand desktop & tray icons
  const stagedIconsDir = path.join(stagedDir, 'icons');
  fs.mkdirSync(stagedIconsDir, { recursive: true });
  for (const iconName of REQUIRED_ICONS) {
    fs.copyFileSync(path.join(desktopIconsDir, iconName), path.join(stagedIconsDir, iconName));
  }
  console.log(`[stage] Copied ${REQUIRED_ICONS.length} desktop icons -> ${stagedIconsDir}`);

  // 4. Materialize production @switchboard/server runtime closure (zero symlinks, zero workspace side-effects)
  const stagedServerAppDir = path.join(stagedDir, 'server', 'apps', 'server');
  stageServerRuntimeClosure(stagedServerAppDir);

  // 5. Verify zero symlinks remain inside .staged/server
  const symlinks = findRemainingSymlinks(path.join(stagedDir, 'server'));
  if (symlinks.length > 0) {
    throw new Error(`Found unmaterialized symlinks in staged server:\n${symlinks.join('\n')}`);
  }
  console.log('[stage] Verified zero symlinks in .staged/server.');

  // 6. Self-check staged Node 24 runtime loading node-pty & cli.js
  const stagedCliEntry = path.join(stagedServerAppDir, 'dist', 'cli.js');
  assertExists(stagedCliEntry, 'Staged cli.js is missing.');

  const selfCheckScript = [
    `import { createRequire } from 'node:module';`,
    `import { pathToFileURL } from 'node:url';`,
    `const req = createRequire(${JSON.stringify(pathToFileURL(stagedCliEntry).href)});`,
    `const loadEsm = async (spec) => import(pathToFileURL(req.resolve(spec)).href);`,
    `const pty = req('node-pty');`,
    `if (typeof pty.spawn !== 'function') throw new Error('node-pty.spawn missing');`,
    `const cli = await import(${JSON.stringify(pathToFileURL(stagedCliEntry).href)});`,
    `if (typeof cli.startCliServer !== 'function') throw new Error('cli.startCliServer missing');`,
    `const aiMod = await loadEsm('ai');`,
    `if (typeof aiMod.streamText !== 'function') throw new Error('ai.streamText missing');`,
    `const openaiMod = await loadEsm('@ai-sdk/openai');`,
    `if (typeof openaiMod.createOpenAI !== 'function') throw new Error('@ai-sdk/openai.createOpenAI missing');`,
    `const anthropicMod = await loadEsm('@ai-sdk/anthropic');`,
    `if (typeof anthropicMod.createAnthropic !== 'function') throw new Error('@ai-sdk/anthropic.createAnthropic missing');`,
    `const googleMod = await loadEsm('@ai-sdk/google');`,
    `if (typeof googleMod.createGoogleGenerativeAI !== 'function') throw new Error('@ai-sdk/google.createGoogleGenerativeAI missing');`,
    `const compatMod = await loadEsm('@ai-sdk/openai-compatible');`,
    `if (typeof compatMod.createOpenAICompatible !== 'function') throw new Error('@ai-sdk/openai-compatible.createOpenAICompatible missing');`,
    `console.log('[stage-check] OK: node', process.version, 'node-pty + cli.js + ai + @ai-sdk/{openai,anthropic,google,openai-compatible} loaded cleanly with zero symlinks.');`,
  ].join(' ');

  console.log('[stage] Running self-check with staged portable node...');
  runChecked(stagedNodeBin, ['--input-type=module', '-e', selfCheckScript], {
    cwd: stagedServerAppDir,
  });
  console.log('[stage] Staging completed successfully.');
}

main();
