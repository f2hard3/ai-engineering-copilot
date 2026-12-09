/** Throws an abort reason if the given AbortSignal has already been aborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }

  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}

/** Builds OpenAI SDK request options when an AbortSignal is provided. */
export function toOpenAiRequestOptions(
  signal?: AbortSignal,
): { signal: AbortSignal } | undefined {
  return signal ? { signal } : undefined;
}
