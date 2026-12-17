import { telegram } from "./telegram.js";

const keysFor = (userId: string): string[] => ["vouch_pk_" + userId];
const legacyKeys = (): string[] => ["vouch_pk"];

const idbOpen = (): Promise<IDBDatabase | null> => {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") { resolve(null); return; }
      const req = indexedDB.open("vouch", 1);
      req.onupgradeneeded = (): void => {
        try { req.result.createObjectStore("kv"); } catch { /* ignore */ }
      };
      req.onsuccess = (): void => resolve(req.result);
      req.onerror = (): void => resolve(null);
    } catch {
      resolve(null);
    }
  });
};

const cloudGet = (key: string): Promise<string | null> => {
  return new Promise((resolve) => {
    const cs = (window as any).Telegram?.WebApp?.CloudStorage;
    if (!cs) { resolve(null); return; }
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      cs.getItem(key, (err: string | null, value?: string) => {
        if (err || !value) finish(null);
        else finish(value);
      });
      // Guard against callbacks that never fire.
      window.setTimeout(() => finish(null), 4000);
    } catch {
      finish(null);
    }
  });
};

const cloudSet = (key: string, value: string): Promise<void> => {
  return new Promise((resolve) => {
    const cs = (window as any).Telegram?.WebApp?.CloudStorage;
    if (!cs) { resolve(); return; }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      cs.setItem(key, value, () => finish());
      window.setTimeout(finish, 4000);
    } catch {
      finish();
    }
  });
};

const isValid = (v: string | null): v is string => !!v && /^0x[0-9a-fA-F]{64}$/.test(v);

export const saveWalletKey = async (userId: string, pk: string): Promise<void> => {
  for (const key of keysFor(userId)) {
    try { localStorage.setItem(key, pk); } catch { /* ignore */ }
    try { sessionStorage.setItem(key, pk); } catch { /* ignore */ }
    await cloudSet(key, pk);
  }
  try {
    const db = await idbOpen();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction("kv", "readwrite");
          for (const key of keysFor(userId)) tx.objectStore("kv").put(pk, key);
          tx.oncomplete = (): void => resolve();
          tx.onerror = (): void => resolve();
        } catch {
          resolve();
        }
      });
    }
  } catch { /* ignore */ }
};

export const loadWalletKey = async (userId: string): Promise<string | null> => {
  // localStorage
  for (const key of keysFor(userId)) {
    let v: string | null = null;
    try { v = localStorage.getItem(key); } catch { /* ignore */ }
    if (isValid(v)) {
      for (const k of keysFor(userId)) { try { localStorage.setItem(k, v!); } catch { /* ignore */ } }
      return v;
    }
  }
  // sessionStorage
  for (const key of keysFor(userId)) {
    let v: string | null = null;
    try { v = sessionStorage.getItem(key); } catch { /* ignore */ }
    if (isValid(v)) {
      for (const k of keysFor(userId)) { try { localStorage.setItem(k, v!); sessionStorage.setItem(k, v!); } catch { /* ignore */ } }
      return v;
    }
  }
  // CloudStorage (retry a few times; Telegram injects the WebApp lazily)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const key of keysFor(userId)) {
      const v = await cloudGet(key);
      if (isValid(v)) {
        for (const k of keysFor(userId)) {
          try { localStorage.setItem(k, v!); } catch { /* ignore */ }
          try { sessionStorage.setItem(k, v!); } catch { /* ignore */ }
          void cloudSet(k, v!);
        }
        return v;
      }
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 300));
  }
  // IndexedDB
  try {
    const db = await idbOpen();
    if (db) {
      for (const key of keysFor(userId)) {
        const v = await new Promise<string | null>((resolve) => {
          try {
            const tx = db.transaction("kv", "readonly");
            const r = tx.objectStore("kv").get(key);
            r.onsuccess = (): void => resolve((r.result as string) ?? null);
            r.onerror = (): void => resolve(null);
          } catch { resolve(null); }
        });
        if (isValid(v)) {
          for (const k of keysFor(userId)) { try { localStorage.setItem(k, v!); } catch { /* ignore */ } }
          return v;
        }
      }
    }
  } catch { /* ignore */ }
  // Legacy fallback: a single shared key from older builds. Migrate it to the
  // user-specific key so it is not reused by another account on this device.
  try {
    for (const key of legacyKeys()) {
      let v: string | null = null;
      try { v = localStorage.getItem(key); } catch { /* ignore */ }
      if (!isValid(v)) {
        try { v = sessionStorage.getItem(key); } catch { /* ignore */ }
      }
      if (isValid(v)) {
        for (const k of keysFor(userId)) {
          try { localStorage.setItem(k, v!); } catch { /* ignore */ }
          try { sessionStorage.setItem(k, v!); } catch { /* ignore */ }
          void cloudSet(k, v!);
        }
        // Remove the shared legacy key to avoid cross-account reuse.
        try { localStorage.removeItem(key); } catch { /* ignore */ }
        try { sessionStorage.removeItem(key); } catch { /* ignore */ }
        return v;
      }
    }
  } catch { /* ignore */ }
  return null;
};

export const clearWalletKey = async (userId: string): Promise<void> => {
  for (const key of keysFor(userId)) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
    try { sessionStorage.removeItem(key); } catch { /* ignore */ }
    try {
      const cs = (window as any).Telegram?.WebApp?.CloudStorage;
      if (cs?.removeItem) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = (): void => { if (settled) return; settled = true; resolve(); };
          try { cs.removeItem(key, () => finish()); } catch { finish(); return; }
          window.setTimeout(finish, 2000);
        });
      }
    } catch { /* ignore */ }
  }
  try {
    const db = await idbOpen();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction("kv", "readwrite");
          for (const key of keysFor(userId)) tx.objectStore("kv").delete(key);
          tx.oncomplete = (): void => resolve();
          tx.onerror = (): void => resolve();
        } catch { resolve(); }
      });
    }
  } catch { /* ignore */ }
};

export const loadWalletKeySync = (userId: string): string | null => {
  for (const key of keysFor(userId)) {
    try {
      const v = localStorage.getItem(key);
      if (isValid(v)) return v;
    } catch { /* ignore */ }
  }
  for (const key of keysFor(userId)) {
    try {
      const v = sessionStorage.getItem(key);
      if (isValid(v)) return v;
    } catch { /* ignore */ }
  }
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith("vouch_pk")) {
        const v = localStorage.getItem(k);
        if (isValid(v)) return v;
      }
    }
  } catch { /* ignore */ }
  return null;
};