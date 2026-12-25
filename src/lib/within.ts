/** Thrown by `within` when the read took longer than allowed. */
export class ReadTimeout extends Error {
  constructor(ms: number) {
    super(`read timed out after ${ms} ms`);
    this.name = "ReadTimeout";
  }
}

/**
 * `read`, or a ReadTimeout after `ms`. The timer is cleared whichever ends
 * first, so a fast read leaves nothing pending. A read that loses the race
 * still finishes in the background, and its result or error is dropped.
 */
export async function within<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReadTimeout(ms)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
