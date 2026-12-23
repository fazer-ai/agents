import { AsyncLocalStorage } from "node:async_hooks";

// The admission slot the delivery being processed holds (./delivery-queue.ts), for work inside it that
// waits on something outside this process for long: it leaves the slot to the next delivery and takes
// one back before it goes on. Its own module because the queue imports the processing. Work that runs
// in no slot (a recovery, a test) leaves nothing and waits for nothing.
export interface DeliverySlot {
  leave(): void;
  retake(): Promise<void>;
}

const current = new AsyncLocalStorage<DeliverySlot>();

export function runInDeliverySlot<T>(slot: DeliverySlot, fn: () => T): T {
  return current.run(slot, fn);
}

export function leaveDeliverySlot(): void {
  current.getStore()?.leave();
}

export async function retakeDeliverySlot(): Promise<void> {
  await current.getStore()?.retake();
}
