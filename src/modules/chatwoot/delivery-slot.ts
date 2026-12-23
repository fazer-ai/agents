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

// Whether the work running now came from the delivery queue.
export function inDeliverySlot(): boolean {
  return current.getStore() !== undefined;
}

// For work with a life of its own that a delivery only happened to start (a scheduler job its wake-up
// claimed): it would otherwise leave and take the slot of a delivery it is not part of.
export function outsideDeliverySlot<T>(fn: () => T): T {
  return current.exit(fn);
}

export function leaveDeliverySlot(): void {
  current.getStore()?.leave();
}

export async function retakeDeliverySlot(): Promise<void> {
  await current.getStore()?.retake();
}
