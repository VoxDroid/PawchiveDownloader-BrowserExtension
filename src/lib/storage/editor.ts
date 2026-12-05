/**
 * Runs tasks one after another. Every change to a stored list goes through
 * one, so two changes at once (a watchlist check while a creator is added,
 * two tabs marking posts read) never write over each other.
 */
export function serial(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>) => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * Changes a stored list in one step, after every change before it. `change`
 * returns the list itself to leave storage untouched.
 */
export function editor<T>(item: { getValue(): Promise<T[]>; setValue(value: T[]): Promise<void> }) {
  const queue = serial();
  return (change: (list: T[]) => T[]): Promise<T[]> =>
    queue(async () => {
      const list = await item.getValue();
      const next = change(list);
      if (next !== list) await item.setValue(next);
      return next;
    });
}
