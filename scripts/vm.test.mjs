import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { scoreTranscript } from './vm/transcription.mjs';
import {
  getVmProfile,
  resolveVmProfile
} from './vm/profiles.mjs';
import {
  createPowerShellEncodedArgs,
  macGuestShellArgs,
  macMicrophoneProbeScript,
  parseDebPackageVersion,
  parseMacAppVersion
} from './vm/commands.mjs';
import {
  createVmE2eSummary,
  validateVmE2eSummary
} from './vm/summary.mjs';
import {
  linuxSilentAudioSetupCommand,
  linuxSilentAudioVerificationCommand,
  linuxSilentSinkName
} from './vm/linux-audio.mjs';
import {
  assertDisposableVmPath,
  shouldRemoveVmReleaseArtefact
} from './vm/cleanup.mjs';

const tempRoots = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function makeTempRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'caul-vm-test-'));
  tempRoots.push(root);
  return root;
}

describe('VM release profiles', () => {
  it('resolves canonical macOS defaults', () => {
    const profile = getVmProfile('macos');

    expect(profile.vmName).toBe('macOS');
    expect(profile.packageType).toBe('app');
    expect(profile.stagedPackagePath).toBe('/Users/alex/caul-e2e/Caul.app');
    expect(profile.releaseDir).toBe('/Users/alex/caul-e2e/release');
    expect(profile.modelDir).toContain('parakeet-tdt-0.6b-v3-int8');
  });

  it('allows environment overrides without mutating profile defaults', () => {
    const profile = resolveVmProfile('linux', {
      CAUL_LINUX_VM_NAME: 'Ubuntu Test',
      CAUL_LINUX_PACKAGE_PATH: '/tmp/caul-test/caul-arm64.deb'
    });

    expect(profile.vmName).toBe('Ubuntu Test');
    expect(profile.stagedPackagePath).toBe('/tmp/caul-test/caul-arm64.deb');
    expect(getVmProfile('linux').vmName).toBe('Ubuntu 24.04.3 ARM64');
  });
});

describe('VM command helpers', () => {
  it('stages Windows packages through the active user over the host bridge', () => {
    const stageSource = readFileSync(path.join(import.meta.dirname, 'vm-stage.mjs'), 'utf8');
    const smokeSource = readFileSync(path.join(import.meta.dirname, 'smoke-parallels-release-vm.mjs'), 'utf8');

    expect(stageSource).toContain("'--current-user'");
    expect(stageSource).toContain('Invoke-WebRequest -UseBasicParsing $url -OutFile $dst');
    expect(stageSource).toContain('if (!(Test-Path $dst)) { throw "Windows package download did not create $dst" }');
    expect(stageSource).toContain('Set-Content -NoNewline "$dst.app-asar.sha256"');
    expect(stageSource).not.toContain("'\\\\\\\\Mac\\\\Home\\\\code\\\\caul\\\\");
    expect(smokeSource).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    expect(smokeSource).toContain('setTimeout(resolve, 90_000)');
    expect(smokeSource).toContain('Get-FileHash -Algorithm SHA256 $candidateAppAsar');
    expect(smokeSource).not.toContain('Start-Process -PassThru -Wait -FilePath $packagePath -ArgumentList "/S"');
  });

  it('encodes PowerShell without losing UNC paths or dollar variables', () => {
    const script = "$src='\\\\Mac\\Home\\code\\caul'; $dst='C:\\\\Users\\\\alex\\\\caul-e2e'";
    const args = createPowerShellEncodedArgs(script);
    const encoded = args.at(-1);
    const decoded = Buffer.from(encoded, 'base64').toString('utf16le');

    expect(args).toEqual(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded]);
    expect(decoded).toContain("\\\\Mac\\Home\\code\\caul");
    expect(decoded).toContain("$dst='C:\\\\Users\\\\alex\\\\caul-e2e'");
  });

  it('quotes macOS guest shell scripts as a single zsh command argument', () => {
    const args = macGuestShellArgs("test -d '/Users/alex/caul-e2e/models/parakeet'");

    expect(args).toEqual([
      '--current-user',
      '/bin/zsh',
      '-lc',
      "'test -d '\\''/Users/alex/caul-e2e/models/parakeet'\\'''"
    ]);
  });

  it('runs microphone checks under the installed app identity with fresh results', () => {
    const script = macMicrophoneProbeScript('/Users/alex/VM Tests/Caul.app');
    expect(script).toContain('mktemp -d');
    expect(script).toContain('open -n -W --env CAUL_PACKAGED_MICROPHONE_SMOKE=1');
    expect(script).toContain("'/Users/alex/VM Tests/Caul.app'");
    expect(script).toContain('cat "$probeDir/result"');
    expect(script).not.toContain('--stream-microphone');
    expect(script).not.toContain('CAUL_MICROPHONE_SMOKE_SECONDS');
    expect(macMicrophoneProbeScript('/Caul.app', { interactive: true }))
      .toContain('--env CAUL_MICROPHONE_SMOKE_SECONDS=20');
  });

  it('parses macOS app bundle versions', () => {
    const root = makeTempRoot();
    const plistPath = path.join(root, 'Caul.app', 'Contents', 'Info.plist');
    mkdirSync(path.dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0">',
      '<dict>',
      '<key>CFBundleShortVersionString</key>',
      '<string>0.1.20</string>',
      '</dict>',
      '</plist>'
    ].join('\n'));

    expect(parseMacAppVersion(path.join(root, 'Caul.app'))).toBe('0.1.20');
  });

  it('parses Debian control package versions', () => {
    const control = [
      'Package: caul',
      'Version: 0.1.20',
      'Architecture: arm64'
    ].join('\n');

    expect(parseDebPackageVersion(control)).toBe('0.1.20');
  });

  it('routes Linux VM playback through a silent null sink', () => {
    const command = linuxSilentAudioSetupCommand();

    expect(command).toContain(`module-null-sink sink_name=${linuxSilentSinkName}`);
    expect(command).toContain(`pactl set-default-sink ${linuxSilentSinkName}`);
    expect(command).toContain('factory.name=support.null-audio-sink');
    expect(command).toContain(`node.name=${linuxSilentSinkName}`);
    expect(command).toContain('wpctl set-default "$silent_id"');
    expect(command).toContain('pactl set-sink-mute "$sink" 1');
    expect(command).toContain('pactl set-sink-volume "$sink" 0%');
    expect(command).toContain('wpctl set-mute "$sink" 1');
    expect(command).toContain('wpctl set-volume "$sink" 0');
  });

  it('verifies non-silent Linux sinks remain muted', () => {
    const command = linuxSilentAudioVerificationCommand();

    expect(command).toContain(`pactl get-default-sink | grep -qx ${linuxSilentSinkName}`);
    expect(command).toContain(`node.name = "${linuxSilentSinkName}"`);
    expect(command).toContain('awk -v id="$silent_id"');
    expect(command).toContain(`$2 != "${linuxSilentSinkName}"`);
    expect(command).toContain('pactl get-sink-mute "$sink" | grep -qi "yes"');
    expect(command).toContain('wpctl get-volume "$sink" | grep -qi "MUTED"');
  });
});

describe('VM summary helpers', () => {
  it('rejects summaries missing required release gates', () => {
    const summary = {
      profile: 'linux',
      vmName: 'Ubuntu 24.04.3 ARM64',
      packagePath: '/home/parallels/caul-e2e/release/caul-arm64.deb',
      packageVersion: '0.1.20',
      gates: {
        package: true,
        onboarding: true
      }
    };

    expect(validateVmE2eSummary(summary).ok).toBe(false);
    expect(validateVmE2eSummary(summary).missing).toContain('privacy');
  });

  it('accepts complete passing summaries', () => {
    const gates = Object.fromEntries([
      'package',
      'onboarding',
      'systemAudio',
      'microphone',
      'audioIsolation',
      'transcription',
      'ai',
      'privacy',
      'cleanup'
    ].map((gate) => [gate, true]));

    const summary = createVmE2eSummary({
      profile: 'win',
      vmName: 'Windows 11',
      packagePath: 'C:\\Users\\alex\\caul-e2e\\release\\Caul-windows-arm64-setup.exe',
      packageVersion: '0.1.20',
      gates
    });

    expect(summary.ok).toBe(true);
    expect(validateVmE2eSummary(summary)).toEqual({ ok: true, missing: [] });
  });
});

describe('VM cleanup helpers', () => {
  it('allows disposable VM release artefacts', () => {
    expect(shouldRemoveVmReleaseArtefact('/home/parallels/caul-e2e/release/caul-arm64.deb', 'linux')).toBe(true);
    expect(shouldRemoveVmReleaseArtefact('C:\\Users\\alex\\caul-e2e\\release\\Caul-windows-arm64-setup.exe', 'win')).toBe(true);
  });

  it('refuses shared source paths', () => {
    expect(() => assertDisposableVmPath('/media/psf/caul/release/caul-arm64.deb', 'linux')).toThrow(/shared source/i);
    expect(() => assertDisposableVmPath('\\\\Mac\\Home\\code\\caul\\release\\Caul-windows-arm64-setup.exe', 'win')).toThrow(/shared source/i);
  });
});

describe('packaged model transcription', () => {
  it('allows a homophone but rejects missing or unrelated output', () => {
    const phrase = 'Caul release transcription smoke.';
    expect(scoreTranscript(phrase, 'Call release transcription smoke.')).toBe(0.75);
    expect(scoreTranscript(phrase, undefined)).toBe(0);
    expect(scoreTranscript(phrase, 'other speech')).toBe(0);
  });
});
