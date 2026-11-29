import { AsyncLocalStorage } from 'node:async_hooks'

export interface ProcessingCorrelationContext {
  traceId: string
  processingId: string
}

export const processingCorrelationContext = new AsyncLocalStorage<ProcessingCorrelationContext>()

export function currentDesktopProcessingContext(): ProcessingCorrelationContext | undefined {
  return processingCorrelationContext.getStore()
}

export function persistedDesktopProcessingContext(value: unknown): Partial<ProcessingCorrelationContext> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const record = value as Record<string, unknown>
  const traceId = typeof record.traceId === 'string' && record.traceId.length > 0 && record.traceId.length <= 128
    ? record.traceId
    : undefined
  const processingId = typeof record.processingId === 'string' && record.processingId.length > 0 && record.processingId.length <= 128
    ? record.processingId
    : undefined
  return {
    ...(traceId ? { traceId } : {}),
    ...(processingId ? { processingId } : {}),
  }
}
