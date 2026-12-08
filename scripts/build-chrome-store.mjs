import { zipSync } from 'fflate';
import sharp from 'sharp';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const packageDir = path.join(distDir, 'chrome-store');
const packageFiles = [
  'service-worker.js',
  'content.js',
  'page-world.js',
  'diagnostics.js',
  'popup.html',
  'popup.js',
  'popup.css'
];

const libFiles = [
  'validation.js',
  'pageType.js',
];

function assertSafeRelativePath(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    path.isAbsolute(relativePath) ||
    relativePath.split(/[\\/]/).includes('..')
  ) {
    throw new Error('Manifest contains an invalid package path: ' + relativePath);
  }
}

async function collectPackageFiles(directory) {
  const files = {};
  const entries = await readdir(directory, { withFileTypes: true });

  entries.sort(function (left, right) {
    return left.name.localeCompare(right.name);
  });

  for (const entry of entries) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, await collectPackageFiles(absolutePath));
    } else if (entry.isFile()) {
      const archivePath = path.relative(packageDir, absolutePath).split(path.sep).join('/');
      files[archivePath] = await readFile(absolutePath);
    }
  }

  return files;
}

async function build() {
  const manifestPath = path.join(rootDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  if (manifest.manifest_version !== 3) {
    throw new Error('Expected a Manifest V3 extension.');
  }
  if (!/^\d+(?:\.\d+){1,3}$/.test(manifest.version || '')) {
    throw new Error('Invalid Chrome extension version in manifest.json: ' + manifest.version);
  }
  if (!manifest.icons || typeof manifest.icons !== 'object') {
    throw new Error('manifest.json must declare extension icons.');
  }

  await rm(packageDir, { recursive: true, force: true });
  await mkdir(packageDir, { recursive: true });

  for (const relativePath of packageFiles) {
    assertSafeRelativePath(relativePath);
    const sourcePath = path.join(rootDir, relativePath);
    await mkdir(path.dirname(path.join(packageDir, relativePath)), { recursive: true });
    await copyFile(sourcePath, path.join(packageDir, relativePath));
  }

  for (const relativePath of libFiles) {
    const sourcePath = path.join(rootDir, 'lib', relativePath);
    await mkdir(path.join(packageDir, 'lib'), { recursive: true });
    await copyFile(sourcePath, path.join(packageDir, 'lib', relativePath));
  }

  for (const [size, relativePath] of Object.entries(manifest.icons)) {
    assertSafeRelativePath(relativePath);
    const sourcePath = path.join(rootDir, relativePath);
    const extension = path.extname(relativePath).toLowerCase();

    if (extension === '.svg') {
      const pngPath = relativePath.slice(0, -extension.length) + '.png';
      const outputPath = path.join(packageDir, pngPath);
      await mkdir(path.dirname(outputPath), { recursive: true });
      await sharp(sourcePath)
        .resize(Number(size), Number(size), { fit: 'contain' })
        .png()
        .toFile(outputPath);
      manifest.icons[size] = pngPath;
    } else if (extension === '.png') {
      await mkdir(path.dirname(path.join(packageDir, relativePath)), { recursive: true });
      await copyFile(sourcePath, path.join(packageDir, relativePath));
    } else {
      throw new Error('Chrome extension icons must be SVG source files or PNG files: ' + relativePath);
    }
  }

  await writeFile(
    path.join(packageDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n'
  );

  await mkdir(distDir, { recursive: true });
  const archivePath = path.join(distDir, 'komoot-geojson-overlay-' + manifest.version + '.zip');
  const temporaryArchivePath = archivePath + '.tmp';
  await rm(temporaryArchivePath, { force: true });

  try {
    const packageFiles = await collectPackageFiles(packageDir);
    await writeFile(temporaryArchivePath, zipSync(packageFiles, { level: 9 }));
    await rm(archivePath, { force: true });
    await rename(temporaryArchivePath, archivePath);
  } catch (error) {
    await rm(temporaryArchivePath, { force: true });
    throw error;
  }

  console.log('Chrome Web Store package created: ' + path.relative(rootDir, archivePath));
  console.log('Unpacked extension for local testing: ' + path.relative(rootDir, packageDir));
}

build().catch(function (error) {
  console.error('Chrome release build failed:', error.message);
  process.exitCode = 1;
});
