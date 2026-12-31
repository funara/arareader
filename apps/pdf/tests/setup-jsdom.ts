function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.get(String(key)) ?? null
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    removeItem(key: string) {
      store.delete(String(key))
    },
    setItem(key: string, value: string) {
      store.set(String(key), String(value))
    },
  }
}

if (typeof window !== 'undefined') {
  const hasWorkingLocal = typeof window.localStorage?.clear === 'function'
  const local = hasWorkingLocal ? window.localStorage : createMemoryStorage()
  if (!hasWorkingLocal) {
    Object.defineProperty(window, 'localStorage', {
      value: local,
      configurable: true,
      writable: true,
    })
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: local,
    configurable: true,
    writable: true,
  })

  const hasWorkingSession = typeof window.sessionStorage?.clear === 'function'
  const session = hasWorkingSession ? window.sessionStorage : createMemoryStorage()
  if (!hasWorkingSession) {
    Object.defineProperty(window, 'sessionStorage', {
      value: session,
      configurable: true,
      writable: true,
    })
  }
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: session,
    configurable: true,
    writable: true,
  })
}
