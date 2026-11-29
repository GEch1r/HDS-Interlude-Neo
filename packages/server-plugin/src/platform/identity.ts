/**
 * HDSI neutral addressing helpers: group ID & account ID normalization.
 */

export function normalizeGroupId(value: string) {
  return String(value || '').trim().replace(/^(?:group|guild):/i, '')
}

export function normalizeAccountId(value: unknown) {
  let normalized = String(value ?? '').trim().toLowerCase()
  for (let index = 0; index < 3; index++) {
    const next = normalized.replace(/^(?:private|user|hdsi):/i, '').trim()
    if (next === normalized) break
    normalized = next
  }
  return normalized
}
