export const GROK_CANCEL_DELIVERY_GRACE_MS = 250;
const GROK_CANCEL_PROMPT_GRACE_MS = 2_000;

export interface GrokFlushableTransport {
  flush(): Promise<void>;
}

export function waitForGrokCancelDelivery(
  transport: GrokFlushableTransport | null | undefined,
  promptSettlement?: Promise<void>,
): Promise<void> {
  let delivery: Promise<void>;
  try {
    delivery = transport?.flush() ?? Promise.resolve();
  } catch {
    delivery = Promise.resolve();
  }

  return new Promise(resolve => {
    const grace = promptSettlement ? GROK_CANCEL_PROMPT_GRACE_MS : GROK_CANCEL_DELIVERY_GRACE_MS;
    const timeout = window.setTimeout(resolve, grace);
    const flushed = promptSettlement ? Promise.allSettled([delivery, promptSettlement]) : delivery;
    void flushed.then(
      () => {
        window.clearTimeout(timeout);
        resolve();
      },
      () => {
        window.clearTimeout(timeout);
        resolve();
      },
    );
  });
}
