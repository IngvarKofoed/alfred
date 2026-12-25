/** Voice input: the parts of recording that don't need a browser (docs/specs/2026-12-25-voice-input-in-chat.md). */

export const MAX_RECORDING_SECONDS = 300;
export const MIN_RECORDING_SECONDS = 0.5;

export const NOTHING_RECORDED = 'Nothing was recorded.';
export const MIC_REFUSED = 'Microphone access was refused.';

const MIME_TYPES = ['audio/webm;codecs=opus', 'audio/mp4'];

/** The first format the browser can record, or undefined to let it choose. */
export function pickMimeType(isTypeSupported: (type: string) => boolean): string | undefined {
  return MIME_TYPES.find((t) => isTypeSupported(t));
}

/** Elapsed time as m:ss. */
export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The error for a recording too short or without data, or undefined when it can be sent. */
export function recordingProblem(seconds: number, bytes: number): string | undefined {
  return seconds < MIN_RECORDING_SECONDS || bytes <= 0 ? NOTHING_RECORDED : undefined;
}
