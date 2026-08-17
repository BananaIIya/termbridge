/**
 * Publish `run` as the current exclusive task. The slot must hold `run`
 * itself — `run.finally(...)` is a different promise, so comparing the two
 * never clears the slot.
 */
export function holdExclusiveSlot<T>(slot: { current: Promise<T> | null }, run: Promise<T>): void {
  slot.current = run;
  void run.finally(() => {
    if (slot.current === run) slot.current = null;
  });
}
