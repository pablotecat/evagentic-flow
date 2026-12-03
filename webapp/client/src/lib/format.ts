import type { ExecutionStatus } from '../api/types';

export const STATUS_LABELS: Record<ExecutionStatus, string> = {
  pending: 'Pendiente',
  running: 'En ejecución',
  succeeded: 'Finalizada',
  failed: 'Fallida',
  interrupted: 'Interrumpida',
};

export const STATUS_ORDER: ExecutionStatus[] = ['running', 'pending', 'succeeded', 'failed', 'interrupted'];

export const COST_SIGNIFICANT_DIGITS = 12;
export const COST_MAX_DECIMALS = 12;

export function formatCostUSD(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'desconocido';
  if (!Number.isFinite(value)) return `${value} USD`;
  const rounded = Number(value.toPrecision(COST_SIGNIFICANT_DIGITS));
  let text = rounded.toFixed(COST_MAX_DECIMALS);
  if (rounded !== 0 && Number(text) === 0) {
    const magnitude = Math.floor(Math.log10(Math.abs(rounded)));
    text = rounded.toFixed(Math.min(100, Math.max(1, 1 - magnitude)));
  }
  const trimmed = text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
  return `${trimmed} USD`;
}

export function relativeTime(createdAt: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - createdAt) / 1000));
  if (seconds < 45) return 'hace instantes';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  return `hace ${Math.round(hours / 24)} d`;
}
