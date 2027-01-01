import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  evaluateAudioIsolationGate,
  verifiedRestart,
  parseSmokeSummaryByType
} from './audio-isolation-gate.mjs';
import { macMicrophoneProbeScript } from './vm/commands.mjs';
import { scoreTranscript } from './vm/transcription.mjs';
import { resolveVmProfile } from './vm/profiles.mjs';

const execFileAsync = promisify(execFile);
const transcriptionExpectedPhrase = 'Caul release transcription smoke. Local transcription emits confirmed text.';
const vmProfile = resolveVmProfile('macos');
const vmName = vmProfile.vmName;
const packagePath = vmProfile.stagedPackagePath;
const backendPath = vmProfile.backendPath;
const modelPath = vmProfile.modelDir;
const packageVersion = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).version;
const userDataDir = process.env.CAUL_MACOS_E2E_USER_DATA ?? '/tmp/caul-macos-e2e-user-data';
const smokeOutputFile = `${userDataDir}/smoke-output.log`;
const summaryDir = path.join(process.cwd(), 'artifacts', 'vm-e2e');
const summaryPath = path.join(summaryDir, 'macos.json');
const keepVmE2eBuilds = process.env.CAUL_VM_E2E_KEEP_BUILDS === '1';

async function runPrlctl(args, options = {}) {
  // Retry only a bare Parallels transport error. Never discard guest output
  // or turn an application failure or timeout into a passing test.
  const transportError = /^PrlJob_(?:GetRetCode|GetResult|Wait): Invalid argument\. An invalid argument was passed\.$/;
  let result = await runPrlctlOnce(args, options);
  for (const backoff of [500, 1500, 3000]) {
    if (result.ok || !transportError.test(result.text)) break;
    await delay(backoff);
    result = await runPrlctlOnce(args, options);
  }
  return result;
}

async function runPrlctlOnce(args, options) {
  if (typeof options.input === 'string') {
    return runPrlctlWithInput(args, options);
  }

  try {
    const result = await execFileAsync('prlctl', args, {
      timeout: options.timeout ?? 15_000,
      maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024
    });

    return {
      ok: true,
      text: result.stdout.trim()
    };
  } catch (error) {
    return {
      ok: false,
      text: `${error.stdout ?? ''}${error.stderr ?? error.message}`.trim()
    };
  }
}

function runPrlctlWithInput(args, options = {}) {
  return new Promise((resolve) => {
    const timeout = options.timeout ?? 15_000;
    const maxBuffer = options.maxBuffer ?? 10 * 1024 * 1024;
    const child = spawn('prlctl', args, {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const chunks = [];
    const errorChunks = [];
    let outputBytes = 0;
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGTERM');
    }, timeout);

    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;

      if (outputBytes <= maxBuffer) {
        chunks.push(chunk);
      }
    });
    child.stderr.on('data', (chunk) => {
      outputBytes += chunk.length;

      if (outputBytes <= maxBuffer) {
        errorChunks.push(chunk);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(chunks).toString('utf8').trim();
      const stderr = Buffer.concat(errorChunks).toString('utf8').trim();

      resolve({
        ok: !killed && code === 0,
        text: `${stdout}${stderr ? `\n${stderr}` : ''}`.trim()
      });
    });
    child.stdin.end(options.input);
  });
}

async function runGuestScript(script, options = {}) {
  return runPrlctl(['exec', vmName, '--current-user', '/bin/zsh', '-s'], {
    ...options,
    input: script
  });
}

// Parallels --current-user can still run in the System bootstrap session.
// Enter the console GUI session for ScreenCaptureKit, then drop to the console user.
function runAudioScript(script) {
  const input = [
    'set -eu',
    'uid=$(stat -f %u /dev/console)',
    '[[ "$uid" -gt 0 ]] || exit 1',
    `exec /bin/launchctl asuser "$uid" /usr/bin/sudo -H -u "#$uid" /bin/zsh -c ${shellQuote(script)}`
  ].join('\n');
  return runPrlctl(['exec', vmName, '/bin/zsh', '-s'], { input, timeout: 45_000 });
}

function extractValue(text, label) {
  const line = text.split('\n').find((candidate) => candidate.trim().startsWith(label));
  return line ? line.split(':').slice(1).join(':').trim() : 'unknown';
}

function parsePrefixedJson(text, prefix) {
  const line = text.split('\n').find((candidate) => candidate.startsWith(`${prefix} `));

  if (!line) {
    return null;
  }

  try {
    return JSON.parse(line.slice(prefix.length + 1));
  } catch {
    return null;
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function formatGate(value) {
  return value ? 'ok' : 'failed';
}

async function writeSummary(summary) {
  await mkdir(summaryDir, { recursive: true });
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
}

async function failMacosE2e(message, { blocked = false, details = '', gates = {} } = {}) {
  const summary = {
    blocked,
    details,
    error: message,
    gates: {
      ai: false,
      audioIsolation: false,
      microphone: false,
      onboarding: false,
      package: false,
      privacy: false,
      systemAudio: false,
      transcription: false,
      ...gates
    },
    ok: false,
    packagePath,
    vmName
  };

  await writeSummary(summary);
  console.error(message);

  if (details) {
    console.error(details);
  }

  console.error(`caul-vm-e2e ${JSON.stringify(summary)}`);
  process.exit(1);
}

const info = await runPrlctl(['list', vmName, '-i']);

if (!info.ok) {
  await failMacosE2e(`Could not inspect Parallels VM "${vmName}".`, {
    blocked: true,
    details: info.text
  });
}

const state = extractValue(info.text, 'State');
const guestTools = extractValue(info.text, 'GuestTools');
const ipAddresses = extractValue(info.text, 'IP Addresses');
const hasGuestIp = /\d+\.\d+\.\d+\.\d+/.test(ipAddresses);
const ready = state === 'running' && /\bstate=(?:installed|possibly_installed)\b/.test(guestTools) && hasGuestIp;

if (!ready) {
  await failMacosE2e(`macOS VM E2E blocked for "${vmName}".`, {
    blocked: true,
    details: [
      `State: ${state}`,
      `Guest Tools: ${guestTools}`,
      `IP Addresses: ${ipAddresses || 'none'}`,
      'Install or repair Parallels Tools, ensure the guest has an IP address, then rerun npm run vm:e2e:macos.'
    ].join('\n')
  });
}

await muteMacosVmAudio();

const appDirectoryCheck = await runPrlctl(['exec', vmName, '/bin/test', '-d', packagePath]);
const appBinaryCheck = await runPrlctl(['exec', vmName, '/bin/test', '-x', `${packagePath}/Contents/MacOS/Caul`]);
const backendBinaryCheck = await runPrlctl(['exec', vmName, '/bin/test', '-x', backendPath]);
const packageCheck = {
  ok: appDirectoryCheck.ok && appBinaryCheck.ok && backendBinaryCheck.ok,
  text: [
    appDirectoryCheck.ok ? '' : `Missing app bundle: ${packagePath}`,
    appBinaryCheck.ok ? '' : `Missing executable app binary: ${packagePath}/Contents/MacOS/Caul`,
    backendBinaryCheck.ok ? '' : `Missing executable backend binary: ${backendPath}`
  ].filter(Boolean).join('\n')
};

if (!packageCheck.ok) {
  await failMacosE2e(`macOS packaged E2E failed while validating ${packagePath}.`, {
    blocked: true,
    details: packageCheck.text
  });
}

console.log('Speak into the host microphone now. The input check lasts 20 seconds.');
const microphoneSmoke = await runAudioScript(
  macMicrophoneProbeScript(packagePath, { interactive: true })
);
const microphoneSignal = parseSmokeSummaryByType(microphoneSmoke.text, 'capture_restart_smoke');
const audioIsolationSummary = await runMacosAudioIsolationSmoke();
const localSmoke = await runGuestScript([
  'set -eu',
  'fixture=$(mktemp -d)',
  `trap 'rm -rf "$fixture"' EXIT`,
  `say -o "$fixture/speech.aiff" ${shellQuote(transcriptionExpectedPhrase)}`,
  'afconvert -f WAVE -d LEI16@16000 -c 1 "$fixture/speech.aiff" "$fixture/speech.wav"',
  `CAUL_PARAKEET_MODEL_DIR=${shellQuote(modelPath)} ${shellQuote(backendPath)} --transcribe-parakeet-wav "$fixture/speech.wav"`
].join('\n'), { timeout: 90_000 });
const localResult = parseSmokeSummaryByType(localSmoke.text, 'parakeet_direct_bench');
const wordOverlap = scoreTranscript(transcriptionExpectedPhrase, localResult?.transcript);
const localOk = localSmoke.ok && wordOverlap >= 0.5;
const rendererLlmSmoke = await runGuestScript([
  `rm -rf ${shellQuote(userDataDir)}`,
  seedMacosUserDataScript(userDataDir, 'cloud'),
  `CAUL_RENDERER_LLM_SMOKE=1 CAUL_LLM_SMOKE_MODE=speculative CAUL_USER_DATA_DIR=${shellQuote(userDataDir)} CAUL_SMOKE_OUTPUT_FILE=${shellQuote(smokeOutputFile)} ${shellQuote(`${packagePath}/Contents/MacOS/Caul`)}`,
  `cat ${shellQuote(smokeOutputFile)} 2>/dev/null || true`
].join('\n'), { timeout: 45_000, maxBuffer: 10 * 1024 * 1024 });
const rendererTranscriptionSmoke = await runGuestScript([
  `rm -rf ${shellQuote(userDataDir)}`,
  seedMacosUserDataScript(userDataDir, 'cloud'),
  `CAUL_RENDERER_TRANSCRIPTION_SMOKE_MS=8000 CAUL_RENDERER_TRANSCRIPTION_SMOKE_NO_LLM=1 CAUL_RENDERER_TRANSCRIPTION_SMOKE_GUI_CLICKS=1 CAUL_RENDERER_TRANSCRIPTION_SMOKE_FAKE_BACKEND=1 CAUL_RENDERER_TRANSCRIPTION_SMOKE_INJECT_TEXT=${shellQuote(transcriptionExpectedPhrase)} CAUL_USER_DATA_DIR=${shellQuote(userDataDir)} CAUL_SMOKE_OUTPUT_FILE=${shellQuote(smokeOutputFile)} ${shellQuote(`${packagePath}/Contents/MacOS/Caul`)}`,
  `cat ${shellQuote(smokeOutputFile)} 2>/dev/null || true`
].join('\n'), { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
const launchSmoke = await runGuestScript([
  `rm -rf ${shellQuote(userDataDir)}`,
  `CAUL_PACKAGED_LAUNCH_SMOKE_MS=250 CAUL_PACKAGED_LAUNCH_SMOKE_REQUIRE_ONBOARDING=1 CAUL_PACKAGED_PRIVACY_SMOKE=1 CAUL_PACKAGED_ONBOARDING_COMPLETION_SMOKE=1 CAUL_PACKAGED_ONBOARDING_SMOKE_ASSUME_PERMISSIONS=1 CAUL_PACKAGED_UPDATER_SMOKE=1 CAUL_DISABLE_MODEL_AUTO_DOWNLOAD=1 CAUL_DISABLE_UPDATE_CHECKS=1 CAUL_USER_DATA_DIR=${shellQuote(userDataDir)} CAUL_SMOKE_OUTPUT_FILE=${shellQuote(smokeOutputFile)} ${shellQuote(`${packagePath}/Contents/MacOS/Caul`)}`,
  `cat ${shellQuote(smokeOutputFile)} 2>/dev/null || true`
].join('\n'), { timeout: 90_000, maxBuffer: 10 * 1024 * 1024 });

const launchSummary = parsePrefixedJson(launchSmoke.text, 'caul-packaged-launch-smoke');
const llmSummary = parsePrefixedJson(rendererLlmSmoke.text, 'caul-renderer-llm-smoke');
const transcriptionSummary = parsePrefixedJson(rendererTranscriptionSmoke.text, 'caul-renderer-transcription-smoke');
// System capture needs a known stimulus. Check microphone input separately from leakage.
const systemAudioOk = audioIsolationSummary.gate.outputDetected;
const microphoneOk = microphoneSmoke.ok
  && microphoneSignal?.permission === 'granted'
  && verifiedRestart(microphoneSignal, 'microphone');
const audioIsolationOk = audioIsolationSummary.ok;
const aiOk = rendererLlmSmoke.ok && (
  Boolean(llmSummary?.ok)
  || Boolean(llmSummary?.speculativeResult?.ok)
  || (typeof llmSummary?.finalValue === 'string' && llmSummary.finalValue.trim().length > 0)
);
const transcriptionErrors = transcriptionSummary?.errors ?? [];
const transcriptionErrorsAreExpectedPermissionNoise = transcriptionErrors.every((error) => (
  typeof error === 'string'
  && (
    error.includes('Screen Recording permission is required')
    || error.includes('SWIFT TASK CONTINUATION MISUSE')
  )
));
const transcriptionCompletedText = Array.isArray(transcriptionSummary?.completed)
  ? transcriptionSummary.completed.join('\n')
  : '';
const transcriptionKnownTextDetected = transcriptionCompletedText.includes(transcriptionExpectedPhrase);
const transcriptionOk = localOk && rendererTranscriptionSmoke.ok
  && Boolean(transcriptionSummary?.detected)
  && transcriptionSummary?.guiClickMode === true
  && Array.isArray(transcriptionSummary?.guiClicks)
  && transcriptionSummary.guiClicks.length >= 2
  && transcriptionSummary.guiClicks.filter((click) => click?.ok === true).length >= 2
  && (transcriptionErrors.length === 0 || (transcriptionKnownTextDetected && transcriptionErrorsAreExpectedPermissionNoise));
const onboardingOk = Boolean(launchSummary?.completion?.ok);
const onboardingGuiClickOk = launchSummary?.completion?.clicked === true
  && launchSummary?.completion?.clickMethod === 'electron-input-event'
  && launchSummary?.completion?.click?.ok === true;
const privacyOk = Boolean(launchSummary?.privacy?.ok);
const updatesOk = Boolean(launchSummary?.updates?.ok);
const installOk = Boolean(launchSummary?.isPackaged);
const ok = installOk && onboardingOk && onboardingGuiClickOk && systemAudioOk && microphoneOk && audioIsolationOk && transcriptionOk && aiOk && privacyOk && updatesOk;
const provisioningIssues = getMacosProvisioningIssues({
  aiOk,
  installOk,
  launchSummary,
  onboardingOk,
  privacyOk,
  transcriptionOk
});
const summary = {
  blocked: !ok && provisioningIssues.length > 0,
  details: provisioningIssues.join('\n'),
  ok,
  gates: {
    ai: aiOk,
    audioIsolation: audioIsolationOk,
    cleanup: false,
    microphone: microphoneOk,
    onboarding: onboardingOk && onboardingGuiClickOk,
    package: installOk,
    privacy: privacyOk,
    systemAudio: systemAudioOk,
    transcription: transcriptionOk,
    updates: updatesOk
  },
  launch: launchSummary,
  audioIsolation: audioIsolationSummary,
  microphoneSignal,
  transcription: {
    ok: transcriptionOk,
    localOk,
    wordOverlap,
    rendererProcessOk: rendererTranscriptionSmoke.ok,
    detected: Boolean(transcriptionSummary?.detected),
    guiClickMode: transcriptionSummary?.guiClickMode === true,
    guiClickCount: Array.isArray(transcriptionSummary?.guiClicks)
      ? transcriptionSummary.guiClicks.length
      : 0,
    guiClicksOk: Array.isArray(transcriptionSummary?.guiClicks)
      && transcriptionSummary.guiClicks.length >= 2
      && transcriptionSummary.guiClicks.every((click) => click?.ok === true),
    knownTextDetected: transcriptionKnownTextDetected,
    errorsAreExpected: transcriptionErrorsAreExpectedPermissionNoise,
    summary: transcriptionSummary,
    rawOutputTail: rendererTranscriptionSmoke.text.slice(-4000)
  },
  packagePath,
  packageVersion,
  profile: 'macos',
  vmName
};

await writeSummary(summary);

console.log(`VM: ${vmName}`);
console.log(`Profile: macos`);
console.log(`Guest IP Addresses: ${ipAddresses || 'not reported by prlctl'}`);
console.log(`Package artefact: ${packagePath}`);
console.log(`Install launch: ${formatGate(installOk)}`);
console.log(`Onboarding completion: ${formatGate(onboardingOk)}`);
console.log(`System audio: ${formatGate(systemAudioOk)}`);
console.log(`Microphone: ${formatGate(microphoneOk)}`);
console.log(`Audio isolation: ${formatAudioIsolationSummary(audioIsolationSummary)}`);
console.log(`Local transcription: ${formatGate(transcriptionOk)}`);
console.log(`AI response: ${formatGate(aiOk)}`);
console.log(`Privacy: ${formatGate(privacyOk)}`);
if (provisioningIssues.length > 0) {
  console.log('Provisioning: blocked');
  for (const issue of provisioningIssues) {
    console.log(`- ${issue}`);
  }
}

if (!ok) {
  process.exit(1);
}

const cleanup = await cleanupMacosE2e();

if (!cleanup.ok) {
  await failMacosE2e('macOS VM E2E cleanup failed after a successful smoke run.', {
    details: cleanup.text,
    gates: summary.gates
  });
}

summary.cleanup = cleanup.summary;
summary.gates.cleanup = true;
await writeSummary(summary);
console.log(`caul-vm-e2e ${JSON.stringify(summary)}`);

async function muteMacosVmAudio() {
  const mute = await runGuestScript("osascript -e 'set volume output muted true' -e 'set volume output volume 0'");

  if (!mute.ok) {
    console.warn(`macOS VM audio mute failed: ${mute.text}`);
  }
}

async function cleanupMacosE2e() {
  if (keepVmE2eBuilds) {
    const summary = { kept: true, reason: 'CAUL_VM_E2E_KEEP_BUILDS=1' };
    console.log(`macOS cleanup: skipped (${summary.reason})`);
    return { ok: true, summary, text: '' };
  }

  const cleanup = await runGuestScript([
    `pkill -x Caul >/dev/null 2>&1 || true`,
    `rm -rf ${shellQuote(userDataDir)}`,
    `rm -rf ${shellQuote(packagePath)}`,
    'rm -f /tmp/caul-audio-isolation.wav /tmp/caul-audio-isolation-output.log /tmp/caul-audio-isolation-mic.log',
    `printf 'caul-macos-cleanup {"kept":false,"removedPackagePath":true,"preservedModelPath":%s}\\n' ${shellQuote(JSON.stringify(modelPath))}`
  ].join('\n'), { timeout: 45_000, maxBuffer: 10 * 1024 * 1024 });
  const cleanupSummary = parsePrefixedJson(cleanup.text, 'caul-macos-cleanup') ?? {
    kept: false,
    preservedModelPath: modelPath,
    raw: cleanup.text
  };

  if (cleanup.ok) {
    console.log(`macOS cleanup: ${JSON.stringify(cleanupSummary)}`);
  }

  return { ok: cleanup.ok, summary: cleanupSummary, text: cleanup.text };
}

function getMacosProvisioningIssues({
  aiOk,
  installOk,
  launchSummary,
  onboardingOk,
  privacyOk,
  transcriptionOk
}) {
  if (!installOk || !privacyOk || !launchSummary) {
    return [];
  }

  const bodyText = String(launchSummary.bodyTextSample ?? '');
  const issues = [];

  if (!onboardingOk && bodyText.includes('Still needed')) {
    issues.push(`The copied packaged app at ${packagePath} launches, but onboarding cannot complete because setup checks are still needed in the macOS VM.`);
  }

  if (!aiOk && bodyText.includes('Not signed in')) {
    issues.push('ChatGPT is not signed in for the packaged app identity/path used by the macOS VM E2E.');
  }

  if (!transcriptionOk && bodyText.includes('Parakeet v3Use')) {
    issues.push('The local transcription smoke did not confirm renderer text; the macOS VM still shows Parakeet v3 as available to select rather than an active ready model for this fresh userData run.');
  }

  return issues;
}

async function runMacosAudioIsolationSmoke() {
  const systemProbe = await runAudioScript([
    macosToneStimulusScript('/tmp/caul-audio-isolation-output.log'),
    `CAUL_AUDIO_HELPER_PATH=${shellQuote(path.posix.join(path.posix.dirname(backendPath), 'CaulAudioHelper'))} `
      + `${shellQuote(backendPath)} --capture-restart-smoke --source system --duration 3`
  ].join('\n'));
  const microphoneProbe = await runAudioScript([
    macosToneStimulusScript('/tmp/caul-audio-isolation-mic.log'),
    macMicrophoneProbeScript(packagePath)
  ].join('\n'));
  const systemRestart = systemProbe.ok
    ? parseSmokeSummaryByType(systemProbe.text, 'capture_restart_smoke')
    : null;
  // Measure leakage against the quieter of two independently started streams.
  const systemDuringOutput = verifiedRestart(systemRestart, 'system')
    ? systemRestart.cycles.reduce((a, b) => a.max_level < b.max_level ? a : b)
    : null;
  const microphoneDuringOutput = microphoneProbe.ok
    ? parseSmokeSummaryByType(microphoneProbe.text, 'microphone_smoke')
    : null;
  const gate = evaluateAudioIsolationGate({
    microphoneDuringOutput,
    systemDuringOutput
  });
  return {
    details: [
      `systemDuringOutput=${JSON.stringify(systemDuringOutput)}`,
      `microphoneDuringOutput=${JSON.stringify(microphoneDuringOutput)}`,
      `gate=${JSON.stringify(gate)}`,
      systemProbe.text,
      microphoneProbe.text
    ].join('\n'),
    gate,
    systemRestart,
    microphoneDuringOutput,
    ok: systemProbe.ok && microphoneProbe.ok && microphoneDuringOutput?.permission === 'granted' && gate.ok,
    systemDuringOutput
  };
}

function macosToneStimulusScript(logPath) {
  return [
    `python3 -c ${shellQuote(macosToneFixturePython())}`,
    `afplay /tmp/caul-audio-isolation.wav >${shellQuote(logPath)} 2>&1 &`,
    'player=$!',
    `trap 'kill "$player" 2>/dev/null || true' EXIT`
  ].join('\n');
}

function macosToneFixturePython() {
  return [
    'import math, struct, wave',
    "path = '/tmp/caul-audio-isolation.wav'",
    'rate = 48000',
    'seconds = 12',
    "with wave.open(path, 'wb') as audio:",
    '    audio.setnchannels(1)',
    '    audio.setsampwidth(2)',
    '    audio.setframerate(rate)',
    '    for n in range(rate * seconds):',
    '        envelope = min(1.0, n / (rate * 0.1), (rate * seconds - n) / (rate * 0.2))',
    '        sample = int(math.sin(2 * math.pi * 880 * n / rate) * max(0.0, envelope) * 12000)',
    "        audio.writeframesraw(struct.pack('<h', sample))"
  ].join('\n');
}

function formatAudioIsolationSummary(summary) {
  if (!summary) {
    return 'not checked';
  }

  return summary.ok
    ? `ok system=${formatLevel(summary.gate?.systemMaxLevel)} microphone=${formatLevel(summary.gate?.microphoneMaxLevel)} limit=${formatLevel(summary.gate?.microphoneLeakLimit)}`
    : `failed system=${formatLevel(summary.gate?.systemMaxLevel)} microphone=${formatLevel(summary.gate?.microphoneMaxLevel)} limit=${formatLevel(summary.gate?.microphoneLeakLimit)}`;
}

function formatLevel(value) {
  return Number.isFinite(Number(value)) ? Number(value).toFixed(6) : 'unknown';
}

function seedMacosUserDataScript(directory, selectedAiProvider = 'cloud') {
  return [
    `mkdir -p ${shellQuote(directory)}`,
    `mkdir -p ${shellQuote(`${directory}/models`)}`,
    `mkdir -p ${shellQuote(`${directory}/Caul`)}`,
    `if [ -d ${shellQuote(modelPath)} ]; then ln -sfn ${shellQuote(modelPath)} ${shellQuote(`${directory}/models/parakeet-tdt-0.6b-v3-int8`)}; fi`,
    `printf '%s\\n' ${shellQuote(JSON.stringify(setupStateSeed(`${directory}/Caul`, selectedAiProvider)))} > ${shellQuote(`${directory}/setup-state.json`)}`,
    `printf '%s\\n' ${shellQuote(JSON.stringify(profileSettingsSeed(selectedAiProvider)))} > ${shellQuote(`${directory}/Caul/settings.json`)}`
  ].join('\n');
}

function setupStateSeed(historyFolder = null, selectedAiProvider = 'cloud') {
  return {
    ...(historyFolder ? { historyFolder } : {}),
    onboardingCompletedAt: new Date().toISOString(),
    selectedAiProvider,
    selectedLocalTranscriptionModel: 'parakeet',
    selectedPiModel: 'openai-codex/gpt-5.6-sol',
    systemAudioPermissionDenied: false,
    systemAudioPermissionGranted: true,
    systemAudioPermissionRequested: true
  };
}

function profileSettingsSeed(selectedAiProvider = 'cloud') {
  return {
    selectedAiProvider,
    selectedLocalTranscriptionModel: 'parakeet',
    version: 1
  };
}
