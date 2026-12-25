import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import {
  MAX_RECORDING_SECONDS,
  MIC_REFUSED,
  NOTHING_RECORDED,
  pickMimeType,
  recordingProblem,
} from './recorder';

export type RecorderState = 'idle' | 'recording' | 'transcribing';

type Options = {
  agentId: string;
  /** The transcript, to be sent like typed text. */
  onText: (text: string) => void;
  onError: (message: string) => void;
};

type Active = {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  startedAt: number;
  /** Stop and send (true) or stop and throw away (false). */
  send: boolean;
};

/** Record from the microphone and transcribe it: idle, recording, transcribing. */
export function useRecorder({ agentId, onText, onError }: Options) {
  const [state, setState] = useState<RecorderState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const active = useRef<Active | undefined>(undefined);
  /** Bumped when a result no longer matters (another agent, unmounted). */
  const epoch = useRef(0);
  const starting = useRef(false);
  const callbacks = useRef({ onText, onError });
  callbacks.current = { onText, onError };

  const release = useCallback(() => {
    const a = active.current;
    active.current = undefined;
    if (!a) return;
    a.stream.getTracks().forEach((t) => t.stop());
    if (a.recorder.state !== 'inactive') {
      a.send = false;
      a.recorder.stop();
    }
  }, []);

  // Another agent or leaving the chat: drop a recording and any transcript on its way.
  useEffect(() => {
    return () => {
      epoch.current++;
      release();
      setState('idle');
    };
  }, [agentId, release]);

  const finish = useCallback(
    async (a: Active, mine: number) => {
      const seconds = (performance.now() - a.startedAt) / 1000;
      const blob = new Blob(a.chunks, { type: a.recorder.mimeType || a.chunks[0]?.type });
      const problem = recordingProblem(seconds, blob.size);
      if (problem) {
        setState('idle');
        callbacks.current.onError(problem);
        return;
      }
      setState('transcribing');
      try {
        const { text } = await api.transcribe(agentId, blob, seconds);
        if (mine !== epoch.current) return;
        setState('idle');
        callbacks.current.onText(text);
      } catch (err) {
        if (mine !== epoch.current) return;
        setState('idle');
        callbacks.current.onError((err as Error).message);
      }
    },
    [agentId],
  );

  const start = useCallback(async () => {
    if (active.current || starting.current) return;
    starting.current = true;
    const mine = epoch.current;
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        if (mine === epoch.current) callbacks.current.onError(MIC_REFUSED);
        return;
      }
      if (mine !== epoch.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const mimeType = pickMimeType((t) => MediaRecorder.isTypeSupported(t));
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      } catch {
        stream.getTracks().forEach((t) => t.stop());
        callbacks.current.onError(NOTHING_RECORDED);
        return;
      }
      const a: Active = { recorder, stream, chunks: [], startedAt: performance.now(), send: true };
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) a.chunks.push(e.data);
      };
      recorder.onstop = () => {
        if (a.send && mine === epoch.current) void finish(a, mine);
        else if (mine === epoch.current) setState('idle');
      };
      active.current = a;
      recorder.start();
      setElapsed(0);
      setState('recording');
    } finally {
      starting.current = false;
    }
  }, [finish]);

  /** Stop and transcribe. */
  const stopAndSend = useCallback(() => {
    const a = active.current;
    if (!a) return;
    active.current = undefined;
    a.stream.getTracks().forEach((t) => t.stop());
    a.send = true;
    if (a.recorder.state !== 'inactive') a.recorder.stop();
  }, []);

  /** Stop and throw the recording away. */
  const cancel = useCallback(() => {
    release();
    setState('idle');
  }, [release]);

  useEffect(() => {
    if (state !== 'recording') return;
    const timer = setInterval(() => {
      const a = active.current;
      if (!a) return;
      const seconds = (performance.now() - a.startedAt) / 1000;
      setElapsed(seconds);
      if (seconds >= MAX_RECORDING_SECONDS) stopAndSend();
    }, 250);
    // iOS stops capture in the background: discard.
    const onHidden = () => {
      if (!document.hidden) return;
      release();
      setState('idle');
      callbacks.current.onError(NOTHING_RECORDED);
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onHidden);
    };
  }, [state, stopAndSend, release]);

  return { state, elapsed, start, stopAndSend, cancel };
}
