/**
 * Runs `task` again `intervalMs` after the previous run settled, so two runs never overlap in
 * this process. `setInterval` starts the next run on time even while the last one is still
 * going, and slow runs pile up on the database (#231).
 *
 * `task` handles its own errors. The returned function stops the repetition and resolves when
 * a run in progress has finished.
 */
export function repeatAfterSettled(task: () => Promise<void>, intervalMs: number): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = task().then(schedule);
    }, intervalMs);
    timer.unref();
  };
  schedule();

  return () => {
    stopped = true;
    clearTimeout(timer);
    return running;
  };
}
