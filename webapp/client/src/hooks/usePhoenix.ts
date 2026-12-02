import { useCallback, useEffect, useState } from 'react';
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

type Loaded = { enabled: boolean; closed: boolean; trace: PhoenixTraceRef | null };

export function usePhoenix(executionId: string, terminal: boolean): PhoenixPanelState {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let cancelled = false;
    if (!terminal) {
      setLoaded(null);
      return () => { cancelled = true; };
    }
    void (async () => {
      try {
        const body = await api<PhoenixState>(`/api/executions/${encodeURIComponent(executionId)}/phoenix`);
        if (!cancelled) setLoaded({ enabled: true, closed: body.closed, trace: body.trace ?? null });
      } catch {
        if (!cancelled) setLoaded({ enabled: false, closed: false, trace: null });
      }
    })();
    return () => { cancelled = true; };
  }, [executionId, terminal, nonce]);
  const send = useCallback(() => {
    if (sending) return;
    setSending(true);
    setError(null);
    void (async () => {
      try {
        await api(`/api/executions/${encodeURIComponent(executionId)}/phoenix/export`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
      } catch (failure) {
        const body = isApiFailure(failure) ? failure.body : null;
        const reason = typeof body?.reason === 'string' ? body.reason
          : typeof body?.error === 'string' ? body.error : 'unknown';
        setError(reason);
      } finally {
        setSending(false);
        setNonce(current => current + 1);
      }
    })();
  }, [executionId, sending]);
  return {
    enabled: loaded?.enabled ?? false,
    closed: loaded?.closed ?? false,
    trace: loaded?.trace ?? null,
    sending,
    error,
    send,
  };
}
