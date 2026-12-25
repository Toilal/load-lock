/** Longer than a client takes to give back the permit of a call it gave up. */
const GIVE_BACK_MS = 3_000;
export const GIVE_BACK_POLL_MS = 250;

/**
 * A claimed permit no work started under may have gone to a call given up,
 * which gives it back: the daemon then offers it again. Whoever sees one it
 * did not claim itself looks again, for a bounded time that leaves at least
 * half of what remains to start the work.
 */
export class GiveBackWindow {
  private endsAt?: number;

  /** `claimed`: such a permit was just seen, to be started by `startDeadline`. Whether to look again before relying on it. */
  lookAgain(claimed: boolean, startDeadline = Infinity): boolean {
    if (!claimed) {
      this.endsAt = undefined;
      return false;
    }
    this.endsAt ??= Date.now() + Math.min(GIVE_BACK_MS, (startDeadline - Date.now()) / 2);
    return Date.now() < this.endsAt;
  }
}
