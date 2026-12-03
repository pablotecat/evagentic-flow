import { useCallback, useEffect, useRef, useState } from 'react';
import { api, isApiFailure } from '../api/client';
import type { PhoenixState, PhoenixTraceRef } from '../api/types';

export type PhoenixPanelState = {
  enabled: boolean;
  closed: boolean;
  trace: PhoenixTraceRef | null;
  sending: boolean;
  error: string | null;
  send: () => void;
};

type Loaded = { executionId: string; enabled: boolean; closed: boolean; trace: PhoenixTraceRef | null };
type ScopedError = { executionId: string; reason: string };
type Refresh = { visit: number; sendSeq: number };

export function usePhoenix(executionId: string, terminal: boolean): PhoenixPanelState {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [sendingFor, setSendingFor] = useState<string | null>(null);
  const [scopedError, setScopedError] = useState<ScopedError | null>(null);
  const [refresh, setRefresh] = useState<Refresh | null>(null);
  const activeExecutionRef = useRef(executionId);
  const visitSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const sendSeqRef = useRef(0);
  const sendingRef = useRef<string | null>(null);
  activeExecutionRef.current = executionId;

  useEffect(() => {
    visitSeqRef.current += 1;
    loadSeqRef.current += 1;
    sendSeqRef.current += 1;
    sendingRef.current = null;
    setSendingFor(null);
    setScopedError(null);
    setLoaded(null);
  }, [executionId]);

  useEffect(() => {
    let cancelled = false;
    const targetId = executionId;
    if (!terminal) {
      loadSeqRef.current += 1;
      setLoaded(null);
      return () => { cancelled = true; };
    }
    if (sendingRef.current === targetId) {
      return () => { cancelled = true; };
    }
    if (refresh?.visit === visitSeqRef.current && refresh.sendSeq !== sendSeqRef.current) {
      return () => { cancelled = true; };
    }
    const seq = ++loadSeqRef.current;
    const sendSeq = sendSeqRef.current;
    void (async () => {
      try {
        const body = await api<PhoenixState>(`/api/executions/${encodeURIComponent(targetId)}/phoenix`);
        if (
          !cancelled
          && activeExecutionRef.current === targetId
          && loadSeqRef.current === seq
          && sendSeqRef.current === sendSeq
        ) {
          setLoaded({ executionId: targetId, enabled: true, closed: body.closed, trace: body.trace ?? null });
          if (body.trace) {
            setScopedError(current => (current?.executionId === targetId ? null : current));
          }
        }
      } catch {
        if (
          !cancelled
          && activeExecutionRef.current === targetId
          && loadSeqRef.current === seq
          && sendSeqRef.current === sendSeq
        ) {
          setLoaded({ executionId: targetId, enabled: false, closed: false, trace: null });
        }
      }
    })();
    return () => { cancelled = true; };
  }, [executionId, terminal, refresh]);

  const sending = sendingFor === executionId;

  const send = useCallback(() => {
    if (sendingRef.current === executionId) return;
    const targetId = executionId;
    const visit = visitSeqRef.current;
    const seq = ++sendSeqRef.current;
    loadSeqRef.current += 1;
    sendingRef.current = targetId;
    setSendingFor(targetId);
    setScopedError(null);
    void (async () => {
      try {
        await api(`/api/executions/${encodeURIComponent(targetId)}/phoenix/export`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
      } catch (failure) {
        if (activeExecutionRef.current === targetId && sendSeqRef.current === seq) {
          const body = isApiFailure(failure) ? failure.body : null;
          const reason = typeof body?.reason === 'string' ? body.reason
            : typeof body?.error === 'string' ? body.error : 'unknown';
          setScopedError({ executionId: targetId, reason });
        }
      } finally {
        if (activeExecutionRef.current === targetId && sendSeqRef.current === seq) {
          sendingRef.current = null;
          setSendingFor(null);
          setRefresh({ visit, sendSeq: seq });
        }
      }
    })();
  }, [executionId]);

  const currentLoaded = loaded?.executionId === executionId ? loaded : null;
  const currentError = scopedError?.executionId === executionId ? scopedError.reason : null;

  return {
    enabled: currentLoaded?.enabled ?? false,
    closed: currentLoaded?.closed ?? false,
    trace: currentLoaded?.trace ?? null,
    sending,
    error: currentError,
    send,
  };
}
