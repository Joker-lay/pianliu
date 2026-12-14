const queues = new Map();

export function storageValue(key) {
  return chrome.storage.session.get(key).then(items => items[key]);
}

// On one key, finish reading and persisting each update before the next one starts.
export function changeStorage(key, update) {
  const previous = queues.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const current = await storageValue(key);
    const value = update(current);
    if (value === current) return value;
    if (value === undefined) await chrome.storage.session.remove(key);
    else await chrome.storage.session.set({ [key]: value });
    return value;
  });
  queues.set(key, next);
  const forget = () => {
    if (queues.get(key) === next) queues.delete(key);
  };
  next.then(forget, forget);
  return next;
}
