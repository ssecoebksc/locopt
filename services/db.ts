
import { User, LocoRecord, UserRole } from '../types';

const DB_NAME = 'LocoTrackDB';
const DB_VERSION = 4;
const STORES = {
  USERS: 'users',
  RECORDS: 'records',
  SETTINGS: 'settings'
};

const DEFAULT_HUB_URL = 'https://desktop-0qgtc3v.tailbf0dbf.ts.net/';
const CHUNK_SIZE = 500 * 1024; // 500KB chunks
const MAX_RETRIES = 3;
const FETCH_TIMEOUT = 15000;
const UPLOAD_TIMEOUT = 60000; // 60 seconds for upload chunks (increased for 4K)

class Database {
  private db: IDBDatabase | null = null;
  private isSyncingInProgress = false;

  async init(): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        this.db = request.result;
        this.ensureDefaultAdmin().then(resolve);
      };
      request.onupgradeneeded = (event) => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORES.USERS)) db.createObjectStore(STORES.USERS, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(STORES.RECORDS)) db.createObjectStore(STORES.RECORDS, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(STORES.SETTINGS)) db.createObjectStore(STORES.SETTINGS, { keyPath: 'key' });
      };
    });
  }

  private async ensureDefaultAdmin(): Promise<void> {
    const users = await this.getUsers();
    if (!users.find(u => u.hrmsId === 'ADMIN1')) {
      await this.saveUser({
        id: 'admin-1',
        password: 'password',
        role: UserRole.ADMIN,
        displayName: 'System Administrator',
        hrmsId: 'ADMIN1'
      });
    }
  }

  async resetAdminAccount(): Promise<void> {
    const users = await this.getUsers();
    const admin = users.find(u => u.hrmsId === 'ADMIN1');
    if (admin) {
      admin.password = 'password';
      await this.saveUser(admin);
    }
  }

  private getStore(name: string, mode: IDBTransactionMode = 'readonly'): IDBObjectStore {
    if (!this.db) throw new Error("Database not initialized");
    return this.db.transaction(name, mode).objectStore(name);
  }

  async getServerUrl(): Promise<string> {
    return this.getSetting('serverUrl', DEFAULT_HUB_URL);
  }

  async setServerUrl(url: string): Promise<void> {
    await this.setSetting('serverUrl', url);
  }

  private async getSetting(key: string, defaultValue: string = ''): Promise<string> {
    return new Promise((resolve) => {
      try {
        const store = this.getStore(STORES.SETTINGS);
        const request = store.get(key);
        request.onsuccess = () => resolve(request.result?.value || defaultValue);
        request.onerror = () => resolve(defaultValue);
      } catch { resolve(defaultValue); }
    });
  }

  private async setSetting(key: string, value: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.SETTINGS, 'readwrite');
      const request = store.put({ key, value });
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  async getRecords(): Promise<LocoRecord[]> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.RECORDS);
      const request = store.getAll();
      request.onsuccess = () => {
        const results = request.result as LocoRecord[];
        resolve(results.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
      };
      request.onerror = () => reject(request.error);
    });
  }

  async getPendingRecords(): Promise<LocoRecord[]> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.RECORDS);
      const request = store.openCursor();
      const results: LocoRecord[] = [];
      request.onsuccess = (event: any) => {
        const cursor = event.target.result;
        if (cursor) {
          const record = cursor.value as LocoRecord;
          if (record.syncStatus !== 'synced') results.push(record);
          cursor.continue();
        } else resolve(results);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async cancelUpload(recordId: string): Promise<void> {
    const records = await this.getRecords();
    const record = records.find(r => r.id === recordId);
    if (record && (record.syncStatus === 'uploading' || record.syncStatus === 'pending')) {
      record.syncStatus = 'failed';
      record.uploadProgress = 0;
      await this.saveRecordToStoreDirectly(record);
    }
  }

  async saveRecord(record: LocoRecord): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.RECORDS, 'readwrite');
      const request = store.put(record);
      request.onsuccess = () => {
        this.pushRecord(record);
        
        // Register Background Sync if supported
        if ('serviceWorker' in navigator && 'SyncManager' in window) {
          navigator.serviceWorker.ready.then(registration => {
            (registration as any).sync.register('sync-records');
          }).catch(err => console.warn('Background sync registration failed', err));
        }
        
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
  }

  async deleteRecord(recordId: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const store = this.getStore(STORES.RECORDS, 'readwrite');
      const request = store.delete(recordId);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });

    const rawUrl = await this.getServerUrl();
    if (rawUrl) {
      const baseUrl = this.cleanUrl(rawUrl);
      try {
        await this.fetchWithTimeout(`${baseUrl}/api/records/${recordId}`, { method: 'DELETE', mode: 'cors' }, 5000);
      } catch (e) { console.warn('Remote delete offline', e); }
    }
  }

  async getUsers(): Promise<User[]> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.USERS);
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async saveUser(user: User): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.USERS, 'readwrite');
      const request = store.put(user);
      request.onsuccess = () => {
        this.pushUser(user);
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
  }

  async deleteUser(userId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.USERS, 'readwrite');
      const request = store.delete(userId);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  private cleanUrl(url: string): string {
    let clean = url.trim();
    if (clean.includes('.ts.net')) {
      if (clean.startsWith('http://')) clean = clean.replace('http://', 'https://');
      else if (!clean.startsWith('https://')) clean = `https://${clean}`;
    } else if (!clean.startsWith('http')) clean = `http://${clean}`;
    if (clean.endsWith('/')) clean = clean.slice(0, -1);
    return clean;
  }

  async testServer(url: string): Promise<boolean> {
    const res = await this.testConnection(url);
    return res.success;
  }

  async testConnection(url: string): Promise<{ success: boolean; message: string; code?: string }> {
    try {
      const target = this.cleanUrl(url);
      const response = await this.fetchWithTimeout(`${target}/`, { mode: 'cors', headers: { 'Accept': 'application/json' } }, 8000);
      if (response.ok) {
        const data = await response.json();
        return data.ready ? { success: true, message: "Hub Linked Successfully." } : { success: false, message: "Hub is initializing.", code: 'BUSY' };
      }
      return { success: false, message: `Server error ${response.status}`, code: 'HTTP_ERR' };
    } catch (err: any) {
      if (err.name === 'AbortError') return { success: false, message: "Timeout. Check Tailscale.", code: 'TIMEOUT' };
      return { success: false, message: "Unreachable Hub.", code: 'OFFLINE' };
    }
  }

  private base64ToUint8Array(base64: string): Uint8Array {
    const binaryString = atob(base64.split(',')[1]);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
    return bytes;
  }

  private async fetchWithTimeout(url: string, options: RequestInit = {}, timeout = FETCH_TIMEOUT): Promise<Response> {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal
      });
      clearTimeout(id);
      return response;
    } catch (error) {
      clearTimeout(id);
      throw error;
    }
  }

  private async uploadInChunks(recordId: string, base64Data: string, baseUrl: string, onProgress?: (progress: number) => void): Promise<string | null> {
    try {
      const bytes = this.base64ToUint8Array(base64Data);
      const totalChunks = Math.ceil(bytes.length / CHUNK_SIZE);
      
      for (let i = 0; i < totalChunks; i++) {
        // Check if upload was cancelled
        const currentRecord = await this.getRecordById(recordId);
        if (!currentRecord || currentRecord.syncStatus !== 'uploading') {
          throw new Error('Upload cancelled');
        }

        const start = i * CHUNK_SIZE;
        const chunk = bytes.slice(start, Math.min(start + CHUNK_SIZE, bytes.length));
        let binary = '';
        for (let j = 0; j < chunk.byteLength; j++) binary += String.fromCharCode(chunk[j]);
        
        let success = false;
        let retries = 0;
        
        while (!success && retries < MAX_RETRIES) {
          try {
            const res = await this.fetchWithTimeout(`${baseUrl}/api/upload/chunk`, { 
              method: 'POST', 
              mode: 'cors', 
              headers: { 'Content-Type': 'application/json' }, 
              body: JSON.stringify({ recordId, chunkIndex: i, totalChunks, data: btoa(binary) }) 
            }, UPLOAD_TIMEOUT);
            
            if (res.ok) {
              success = true;
            } else {
              retries++;
              if (retries < MAX_RETRIES) await new Promise(r => setTimeout(r, 1000 * retries));
            }
          } catch (e) {
            retries++;
            if (retries < MAX_RETRIES) await new Promise(r => setTimeout(r, 1000 * retries));
          }
        }
        
        if (!success) throw new Error(`Chunk ${i} failed after ${MAX_RETRIES} retries`);
        
        if (onProgress) {
          const progress = Math.round(((i + 1) / (totalChunks + 1)) * 100);
          onProgress(progress);
        }
      }
      
      const assembleRes = await this.fetchWithTimeout(`${baseUrl}/api/upload/assemble`, { 
        method: 'POST', 
        mode: 'cors', 
        headers: { 'Content-Type': 'application/json' }, 
        body: JSON.stringify({ recordId }) 
      });
      
      if (assembleRes.ok) {
        const data = await assembleRes.json();
        if (onProgress) onProgress(100);
        return data.imageUrl;
      }
    } catch (e) { console.error('Chunked upload failed', e); }
    return null;
  }

  async sendHeartbeat(userId: string): Promise<void> {
    const rawUrl = await this.getServerUrl();
    if (!rawUrl) return;
    const baseUrl = this.cleanUrl(rawUrl);
    try {
      await this.fetchWithTimeout(`${baseUrl}/api/users/${userId}/heartbeat`, { method: 'POST', mode: 'cors' }, 5000);
    } catch (e) { console.warn('Heartbeat failed', e); }
  }

  async pushRecord(record: LocoRecord): Promise<boolean> {
    if (record.syncStatus === 'synced' || record.syncStatus === 'uploading') return false;
    
    const rawUrl = await this.getServerUrl();
    if (!rawUrl) return false;
    const baseUrl = this.cleanUrl(rawUrl);
    try {
      record.syncStatus = 'uploading';
      record.uploadProgress = 0;
      await this.saveRecordToStoreDirectly(record);

      let imageUrl = null;
      if (record.image && record.image.startsWith('data:image')) {
        imageUrl = await this.uploadInChunks(record.id, record.image, baseUrl, async (progress) => {
          // Check if still uploading before updating progress
          const r = await this.getRecordById(record.id);
          if (r && r.syncStatus === 'uploading') {
            record.uploadProgress = progress;
            await this.saveRecordToStoreDirectly(record);
          }
        });
        
        if (!imageUrl) {
          // If it wasn't explicitly cancelled to 'failed', then it's a real failure
          const r = await this.getRecordById(record.id);
          if (r && r.syncStatus === 'uploading') {
            record.syncStatus = 'failed';
            await this.saveRecordToStoreDirectly(record);
          }
          return false; 
        }
      } else imageUrl = record.image;
      
      // Final check before posting record
      const finalRecord = await this.getRecordById(record.id);
      if (!finalRecord || finalRecord.syncStatus !== 'uploading') return false;

      const response = await this.fetchWithTimeout(`${baseUrl}/api/records`, { 
        method: 'POST', 
        mode: 'cors', 
        headers: { 'Content-Type': 'application/json' }, 
        body: JSON.stringify({ ...record, image: imageUrl }) 
      });
      
      if (response.ok) {
        record.syncStatus = 'synced';
        record.uploadProgress = 100;
        record.image = imageUrl || record.image;
        await this.saveRecordToStoreDirectly(record);
        return true;
      } else {
        record.syncStatus = 'failed';
        await this.saveRecordToStoreDirectly(record);
      }
    } catch (e) { 
      console.warn('Record push failed', e); 
      record.syncStatus = 'failed';
      await this.saveRecordToStoreDirectly(record);
    }
    return false;
  }

  async pushUser(user: User): Promise<boolean> {
    const rawUrl = await this.getServerUrl();
    if (!rawUrl) return false;
    const baseUrl = this.cleanUrl(rawUrl);
    try {
      const response = await this.fetchWithTimeout(`${baseUrl}/api/users`, { 
        method: 'POST', 
        mode: 'cors', 
        headers: { 'Content-Type': 'application/json' }, 
        body: JSON.stringify(user) 
      });
      return response.ok;
    } catch (e) { console.warn('User push failed', e); }
    return false;
  }

  async syncUsers(): Promise<{ pushed: number, pulled: number, error?: string }> {
    const rawUrl = await this.getServerUrl();
    if (!rawUrl) return { pushed: 0, pulled: 0 };
    const baseUrl = this.cleanUrl(rawUrl);
    let pushed = 0, pulled = 0;
    try {
      const lastSync = await this.getSetting('lastUserSync', '');
      const userRes = await this.fetchWithTimeout(`${baseUrl}/api/users${lastSync ? `?since=${encodeURIComponent(lastSync)}` : ''}`, { mode: 'cors' });
      if (userRes.ok) {
        const serverUsers = await userRes.json();
        let maxUpdatedAt = lastSync;
        for (const sUser of serverUsers) {
          await this.saveUserToStoreDirectly(sUser);
          if (!maxUpdatedAt || new Date(sUser.updatedAt) > new Date(maxUpdatedAt)) maxUpdatedAt = sUser.updatedAt;
          pulled++;
        }
        if (maxUpdatedAt) await this.setSetting('lastUserSync', maxUpdatedAt);
      }
    } catch (e: any) { return { pushed, pulled, error: e.message }; }
    return { pushed, pulled };
  }

  async syncRecords(): Promise<{ pushed: number, pulled: number, error?: string }> {
    const rawUrl = await this.getServerUrl();
    if (!rawUrl) return { pushed: 0, pulled: 0 };
    const baseUrl = this.cleanUrl(rawUrl);
    let pushed = 0, pulled = 0;
    try {
      const lastSync = await this.getSetting('lastRecordSync', '');
      const recordsRes = await this.fetchWithTimeout(`${baseUrl}/api/records${lastSync ? `?since=${encodeURIComponent(lastSync)}` : ''}`, { mode: 'cors' });
      if (recordsRes.ok) {
        const serverRecords = await recordsRes.json();
        let maxUpdatedAt = lastSync;
        for (const sRecord of serverRecords) {
          sRecord.syncStatus = 'synced';
          if (sRecord.image && sRecord.image.startsWith('/storage/')) sRecord.image = `${baseUrl}/api/view-image?path=${sRecord.image}`;
          await this.saveRecordToStoreDirectly(sRecord);
          if (!maxUpdatedAt || new Date(sRecord.serverUpdatedAt) > new Date(maxUpdatedAt)) maxUpdatedAt = sRecord.serverUpdatedAt;
          pulled++;
        }
        if (maxUpdatedAt) await this.setSetting('lastRecordSync', maxUpdatedAt);
      }
      const pending = await this.getPendingRecords();
      for (const record of pending) {
        // Skip if already uploading (might be from a previous call or background sync)
        if (record.syncStatus === 'uploading') continue;
        
        // Check connection before each record push to avoid hanging in a loop if offline
        const isOnline = await this.testServer(baseUrl);
        if (!isOnline) break;
        if (await this.pushRecord(record)) pushed++;
      }
    } catch (e: any) { return { pushed, pulled, error: e.message }; }
    return { pushed, pulled };
  }

  async getRecordById(id: string): Promise<LocoRecord | null> {
    return new Promise((resolve) => {
      try {
        const store = this.getStore(STORES.RECORDS);
        const request = store.get(id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  async syncWithServer(): Promise<{ pushed: number, pulled: number, error?: string }> {
    if (this.isSyncingInProgress) return { pushed: 0, pulled: 0 };
    this.isSyncingInProgress = true;
    try {
      const userRes = await this.syncUsers();
      const recordRes = await this.syncRecords();
      return { pushed: userRes.pushed + recordRes.pushed, pulled: userRes.pulled + recordRes.pulled, error: userRes.error || recordRes.error };
    } finally {
      this.isSyncingInProgress = false;
    }
  }

  private async saveRecordToStoreDirectly(record: LocoRecord): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.RECORDS, 'readwrite');
      const request = store.put(record);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  private async saveUserToStoreDirectly(user: User): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.USERS, 'readwrite');
      const request = store.put(user);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }
}

export const db = new Database();
export const initDb = async () => await db.init();
