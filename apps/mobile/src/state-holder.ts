/** State flows down through `getState`; screens subscribe with useSyncExternalStore. */
export abstract class StateHolder<S> {
  private readonly listeners = new Set<() => void>();

  protected constructor(private state: S) {}

  readonly getState = (): S => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  protected update(patch: Partial<S>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
