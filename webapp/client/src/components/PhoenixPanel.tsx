import { ExternalLink, Send } from 'lucide-react';
import { noticeClass } from '../lib/ui';
import { PHOENIX_ERRORS } from '../lib/labels';
import { usePhoenix } from '../hooks/usePhoenix';

type Props = {
  executionId: string;
  terminal: boolean;
};

export function PhoenixPanel({ executionId, terminal }: Props) {
  const phoenix = usePhoenix(executionId, terminal);
  if (!phoenix.enabled) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs" data-phoenix-panel="">
      {phoenix.trace ? (
        <a
          href={phoenix.trace.viewerURL}
          target="_blank"
          rel="noopener noreferrer"
          data-phoenix-trace={phoenix.trace.traceID}
          className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-3 py-1.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-sky-500 dark:bg-sky-500 dark:hover:bg-sky-400"
        >
          <ExternalLink className="size-4" aria-hidden="true" />
          Ver en Phoenix
        </a>
      ) : phoenix.closed ? (
        <button
          type="button"
          onClick={phoenix.send}
          disabled={phoenix.sending}
          data-phoenix-send=""
          className="inline-flex items-center gap-1.5 rounded-xl bg-slate-700 px-3 py-1.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-slate-600 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-slate-600 dark:hover:bg-slate-500"
        >
          <Send className="size-4" aria-hidden="true" />
          {phoenix.sending ? 'Enviando…' : 'Enviar a Phoenix'}
        </button>
      ) : null}
      {phoenix.error && (
        <p className={noticeClass} data-phoenix-error={phoenix.error}>
          {PHOENIX_ERRORS[phoenix.error] ?? PHOENIX_ERRORS.unknown}
        </p>
      )}
    </div>
  );
}
