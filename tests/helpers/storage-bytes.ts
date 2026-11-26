export function storageBytes(data: Record<string, unknown> | Map<string, unknown>) {
  return async (keys: string[] | null): Promise<number> => {
    const existing = data instanceof Map ? data : new Map(Object.entries(data));
    return (keys ?? [...existing.keys()]).reduce((size, key) => {
      const value = JSON.stringify(existing.get(key));
      return value === undefined ? size : size + Buffer.byteLength(key) + Buffer.byteLength(value);
    }, 0);
  };
}
