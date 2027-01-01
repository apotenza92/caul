import { describe, expect, it } from 'vitest';

import {
  evaluateAudioIsolationGate,
  hasAudioSignal,
  verifiedRestart,
  parseSmokeSummaryByType
} from './audio-isolation-gate.mjs';

describe('audio isolation VM gate', () => {
  it('requires two non-silent cycles from the requested capture source', () => {
    const active = { capture_started: true, audio_frames: 12, level_events: 12, max_level: 0.1 };
    const summary = { ok: true, source: 'system', cycles: [active, active] };
    expect(verifiedRestart(summary, 'system')).toBe(true);
    expect(verifiedRestart(summary, 'microphone')).toBe(false);
    expect(verifiedRestart({ ...summary, cycles: [active] }, 'system')).toBe(false);
    expect(verifiedRestart({ ...summary, cycles: [active, { ...active, max_level: 0 }] }, 'system')).toBe(false);
    expect(verifiedRestart({ ...summary, ok: false }, 'system')).toBe(false);
  });

  it('rejects silent input and unavailable output even when microphone capture started', () => {
    const silent = { audio_frames: 12, capture_started: true, level_events: 12, max_level: 0 };
    const unavailable = { audio_frames: 0, capture_started: false, level_events: 0, max_level: 0 };
    expect(hasAudioSignal(silent)).toBe(false);
    expect(hasAudioSignal({ ...silent, max_level: 0.05 })).toBe(true);
    expect(hasAudioSignal({ ...unavailable, max_level: 0.05 })).toBe(false);
    expect(evaluateAudioIsolationGate({
      microphoneDuringOutput: silent,
      systemDuringOutput: unavailable
    }).ok).toBe(false);
  });

  it('passes when output stimulus reaches system capture without microphone leakage', () => {
    const result = evaluateAudioIsolationGate({
      microphoneDuringOutput: {
        audio_frames: 12,
        capture_started: true,
        detected: false,
        level_events: 12,
        max_level: 0.00005
      },
      systemDuringOutput: {
        audio_frames: 18,
        capture_started: true,
        detected: true,
        level_events: 18,
        max_level: 0.02
      }
    });

    expect(result.ok).toBe(true);
    expect(result.outputDetected).toBe(true);
    expect(result.microphoneLeakDetected).toBe(false);
  });

  it('fails when output stimulus is visible on microphone capture', () => {
    const result = evaluateAudioIsolationGate({
      microphoneDuringOutput: {
        audio_frames: 12,
        capture_started: true,
        detected: true,
        level_events: 12,
        max_level: 0.004
      },
      systemDuringOutput: {
        audio_frames: 18,
        capture_started: true,
        detected: true,
        level_events: 18,
        max_level: 0.02
      }
    });

    expect(result.ok).toBe(false);
    expect(result.microphoneLeakDetected).toBe(true);
  });

  it('parses the newest matching backend smoke summary', () => {
    const summary = parseSmokeSummaryByType([
      '{"type":"system_audio_smoke","max_level":0.001}',
      '{"type":"microphone_smoke","max_level":0.2}',
      '{"type":"system_audio_smoke","max_level":0.003}'
    ].join('\n'), 'system_audio_smoke');

    expect(summary).toEqual({
      type: 'system_audio_smoke',
      max_level: 0.003
    });
  });
});
