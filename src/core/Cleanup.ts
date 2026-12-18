/** Collect independent failures without changing the caller's shutdown order. */
export class Cleanup {
  private readonly errors: unknown[] = [];

  attempt(operation: () => void): void {
    try {
      operation();
    } catch (error) {
      this.errors.push(error);
    }
  }

  async run(operation: () => void | Promise<unknown>): Promise<boolean> {
    try {
      await operation();
      return true;
    } catch (error) {
      this.errors.push(error);
      return false;
    }
  }

  throwIfFailed(message: string): void {
    if (this.errors.length === 1) throw this.errors[0];
    if (this.errors.length) throw new AggregateError(this.errors, message);
  }
}
