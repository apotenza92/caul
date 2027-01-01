import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const configPath = require.resolve('../electron-builder.config.cjs');
const packageJson = require('../package.json');

function loadConfig(env = {}) {
  const originalEnv = {
    CAUL_PACKAGE_ARCH: process.env.CAUL_PACKAGE_ARCH,
    CAUL_PACKAGE_PLATFORM: process.env.CAUL_PACKAGE_PLATFORM,
    FORCE_BETA_BUILD: process.env.FORCE_BETA_BUILD,
    FORCE_DEV_BUILD: process.env.FORCE_DEV_BUILD,
    FORCE_DEV_PRIVATE_BUILD: process.env.FORCE_DEV_PRIVATE_BUILD
  };

  delete process.env.CAUL_PACKAGE_ARCH;
  delete process.env.CAUL_PACKAGE_PLATFORM;
  delete process.env.FORCE_BETA_BUILD;
  delete process.env.FORCE_DEV_BUILD;
  delete process.env.FORCE_DEV_PRIVATE_BUILD;
  Object.assign(process.env, env);
  delete require.cache[configPath];

  try {
    return require(configPath);
  } finally {
    delete require.cache[configPath];
    restoreEnv(originalEnv);
  }
}

function restoreEnv(env) {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'undefined') {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('packaged dependency boundary', () => {
  it('ships only dependencies used directly by the Electron runtime', () => {
    for (const packageName of [
      '@base-ui/react',
      '@fontsource-variable/geist',
      '@tailwindcss/vite',
      'class-variance-authority',
      'clsx',
      'lucide-react',
      'react',
      'react-dom',
      'react-markdown',
      'tailwind-merge',
      'tailwindcss',
      'tw-animate-css',
      'ws'
    ]) {
      expect(packageJson.dependencies?.[packageName]).toBeUndefined();
      expect(packageJson.devDependencies?.[packageName]).toEqual(expect.any(String));
    }

    for (const packageName of [
      '@earendil-works/pi-coding-agent',
      'brace-expansion',
      'electron-updater',
      'pdfjs-dist',
      'tuf-js'
    ]) {
      expect(packageJson.dependencies?.[packageName]).toEqual(expect.any(String));
    }
  });
});

describe('Pi native package targets', () => {
  it.each([
    ['darwin', 'arm64'], ['linux', 'arm64'], ['linux', 'x64'],
    ['win32', 'arm64'], ['win32', 'x64']
  ])('excludes every foreign Pi helper for %s %s', (platform, arch) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = loadConfig({ CAUL_PACKAGE_PLATFORM: platform, CAUL_PACKAGE_ARCH: arch });
    const { getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher');
    const include = getNodeModuleFileMatcher(process.cwd(), 'release', (value) => value, {}, {
      config,
      debugLogger: { isEnabled: false }
    }).createFilter();
    for (const os of ['darwin', 'win32', 'linux']) {
      for (const cpu of ['x64', 'arm64']) {
        const binary = os === 'linux' ? 'linux-platform-x11.node' : `${os}-platform.node`;
        const file = resolve(`node_modules/@earendil-works/pi-tui/native/${os}/prebuilds/${os}-${cpu}/${binary}`);
        expect(include(file, statSync(file))).toBe(os === platform && cpu === arch);
      }
    }
  });
});

describe('electron-builder macOS config', () => {
  it('keeps only Caul-supported Electron languages and runtime package files', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const config = loadConfig();

    expect(config.electronLanguages).toEqual(['en', 'en-US', 'en-GB', 'en_US', 'en_GB']);
    expect(config.files).toEqual(expect.arrayContaining([
      '!dist/**/*.map',
      'electron/**/*.cjs',
      'electron/**/*.json',
      '!node_modules/**/*.d.ts',
      '!node_modules/**/*.d.cts',
      '!node_modules/**/*.d.mts',
      '!node_modules/**/*.map'
    ]));
    expect(config.files).not.toContain('electron/**/*');
    expect(config.files).not.toContain('assets/icons/**/*');
  });

  it('marks packaged stable and beta macOS apps as Dockless agents', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(loadConfig().mac.extendInfo.LSUIElement).toBe(true);
    expect(loadConfig({ FORCE_BETA_BUILD: 'true' }).mac.extendInfo.LSUIElement).toBe(true);
  });

  it('keeps the packaged dev macOS app Dock-visible for UI inspection', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(loadConfig({ FORCE_DEV_BUILD: 'true' }).mac.extendInfo.LSUIElement).toBeUndefined();
    expect(loadConfig({ FORCE_DEV_BUILD: 'true' }).directories.output).toBe('release-dev');
  });

  it('can build a Dockless private packaged dev macOS app separately', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const config = loadConfig({
      FORCE_DEV_BUILD: 'true',
      FORCE_DEV_PRIVATE_BUILD: 'true'
    });

    expect(config.mac.extendInfo.LSUIElement).toBe(true);
    expect(config.directories.output).toBe('release-dev-private');
    expect(config.appId).toBe('dev.caul.app.dev-private');
    expect(config.productName).toBe('Caul Dev-Private');
  });
});

describe('electron-builder Windows config', () => {
  it('uses the product name without the version in Windows Apps uninstall entries', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(loadConfig().nsis.uninstallDisplayName).toBe('${productName}');
  });

  it('bundles the Windows-targeted backend for Windows arm64 packages', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const config = loadConfig({
      CAUL_PACKAGE_ARCH: 'arm64',
      CAUL_PACKAGE_PLATFORM: 'win'
    });

    expect(config.extraResources[0]).toMatchObject({
      from: 'target/aarch64-pc-windows-msvc/release/caul-desktop-backend.exe',
      to: 'bin/caul-desktop-backend.exe'
    });
  });

  it('uses the packaged application dependency tree for Pi', () => {
    const config = loadConfig({
      CAUL_PACKAGE_ARCH: 'arm64',
      CAUL_PACKAGE_PLATFORM: 'win'
    });

    expect(config.extraResources).not.toContainEqual(expect.objectContaining({
      to: expect.stringContaining('pi-coding-agent')
    }));
  });

  it('pins the stable Windows package to its TUF channel contract', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const config = loadConfig({
      CAUL_PACKAGE_ARCH: 'x64',
      CAUL_PACKAGE_PLATFORM: 'win'
    });

    expect(config.extraMetadata).toMatchObject({
      caulReleaseChannel: 'stable',
      caulTufRepositoryUrl: 'https://raw.githubusercontent.com/apotenza92/caul/updates/stable/win32/x64/tuf',
      caulUpdateFeedUrl: 'https://raw.githubusercontent.com/apotenza92/caul/updates/stable/win32/x64',
      caulUpdateTargetName: 'latest.yml'
    });
  });
});

describe('electron-builder Linux config', () => {
  it('bundles the Linux-targeted backend for Linux arm64 packages', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const config = loadConfig({
      CAUL_PACKAGE_ARCH: 'arm64',
      CAUL_PACKAGE_PLATFORM: 'linux'
    });

    expect(config.extraResources[0]).toMatchObject({
      from: 'target/aarch64-unknown-linux-gnu/release/caul-desktop-backend',
      to: 'bin/caul-desktop-backend'
    });
  });

  it('bundles the Linux-targeted backend for Linux x64 packages', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const config = loadConfig({
      CAUL_PACKAGE_ARCH: 'x64',
      CAUL_PACKAGE_PLATFORM: 'linux'
    });

    expect(config.extraResources[0]).toMatchObject({
      from: 'target/x86_64-unknown-linux-gnu/release/caul-desktop-backend',
      to: 'bin/caul-desktop-backend'
    });
  });

  it('pins beta AppImages to the distinct beta TUF channel contract', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const config = loadConfig({
      CAUL_PACKAGE_ARCH: 'arm64',
      CAUL_PACKAGE_PLATFORM: 'linux',
      FORCE_BETA_BUILD: 'true'
    });

    expect(config.extraMetadata).toMatchObject({
      caulReleaseChannel: 'beta',
      caulTufRepositoryUrl: 'https://raw.githubusercontent.com/apotenza92/caul/updates/beta/linux/arm64/tuf',
      caulUpdateTargetName: 'beta-linux-arm64.yml'
    });
  });
});
