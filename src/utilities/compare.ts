/** Code-unit order, the same as a bare `sort()`: deterministic on every locale. */
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
