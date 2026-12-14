type Cleanup = () => void;

let cleanups: Cleanup[] = [];

export const registerCleanup = (fn: Cleanup): void => {
  cleanups.push(fn);
};

export const runCleanups = (): void => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      // A failing cleanup must not block navigation.
    }
  }
};
