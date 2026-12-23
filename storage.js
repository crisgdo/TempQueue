(() => {
  const SYNC_INDEX_KEY = 'sync_index';
  const SAVE_KEY_PREFIX = 'save_';
  const MAX_SYNC_ITEM_BYTES = 7900;
  const MAX_SYNC_TOTAL_BYTES = 102400;
  const COMPACTION_TIERS = [
    [60, 30],
    [45, 20],
    [30, 12],
    [18, 0],
    [10, 0]
  ];

  const encoder = new TextEncoder();
  let migrationPromise = null;
  let migrationDone = false;

  function saveKey(saveId) {
    return `${SAVE_KEY_PREFIX}${saveId}`;
  }

  function truncateText(text, maxLen) {
    const str = String(text || '').trim();
    if (maxLen <= 0 || !str) return '';
    if (str.length <= maxLen) return str;
    if (maxLen <= 1) return str.slice(0, maxLen);
    return `${str.slice(0, maxLen - 1)}…`;
  }

  function normalizeResumeTime(seconds) {
    const num = Number(seconds);
    if (!Number.isFinite(num) || num < 5) return 0;
    return Math.floor(num);
  }

  function translateSyncError(error) {
    const msg = String(error?.message || error || '');
    if (msg.includes('QUOTA_BYTES_PER_ITEM')) {
      return new Error('Save muito grande para a nuvem (limite por item atingido).');
    }
    if (msg.includes('QUOTA_BYTES')) {
      return new Error(
        'Limite de armazenamento na nuvem atingido (100 KB). Exclua saves antigos para liberar espaço.'
      );
    }
    if (msg.includes('MAX_WRITE_OPERATIONS')) {
      return new Error(
        'Muitas gravações na nuvem em pouco tempo. Aguarde alguns segundos e tente novamente.'
      );
    }
    return error instanceof Error ? error : new Error(msg || 'Erro ao acessar armazenamento.');
  }

  function compactSave(save) {
    const key = saveKey(save.id);

    for (const [titleMax, channelMax] of COMPACTION_TIERS) {
      const compact = {
        n: String(save.name || 'Fila').slice(0, 80),
        ca: save.createdAt || Date.now(),
        ua: save.updatedAt || save.createdAt || Date.now(),
        v: (save.videos || []).map((video) => {
          const item = {
            i: video.videoId,
            t: truncateText(video.title || 'Vídeo sem título', titleMax)
          };
          const channel = truncateText(video.channel, channelMax);
          if (channel) item.c = channel;
          if (video.watched) item.w = 1;
          const rt = normalizeResumeTime(video.resumeTime);
          if (!video.watched && rt >= 5) item.r = rt;
          return item;
        })
      };

      const byteSize = encoder.encode(key + JSON.stringify(compact)).length;
      if (byteSize <= MAX_SYNC_ITEM_BYTES) {
        return compact;
      }
    }

    throw new Error(
      'Save excede o limite de 8 KB por item na nuvem. Reduza a quantidade de vídeos.'
    );
  }

  function expandSave(saveId, raw) {
    if (!raw || typeof raw !== 'object') return null;

    const rawVideos = Array.isArray(raw.v)
      ? raw.v
      : Array.isArray(raw.videos)
        ? raw.videos
        : [];

    return {
      id: saveId,
      name: raw.n ?? raw.name ?? 'Fila salva',
      createdAt: raw.ca ?? raw.createdAt ?? Date.now(),
      updatedAt: raw.ua ?? raw.updatedAt ?? raw.ca ?? raw.createdAt ?? Date.now(),
      videos: rawVideos.map((v) => ({
        videoId: v.i ?? v.videoId,
        title: v.t ?? v.title ?? 'Vídeo sem título',
        channel: v.c ?? v.channel ?? '',
        watched: Boolean(v.w ?? v.watched),
        resumeTime: v.w || v.watched ? 0 : normalizeResumeTime(v.r ?? v.resumeTime)
      }))
    };
  }

  function applyLocalResumeCache(save, localResumeCache) {
    if (!save || !localResumeCache) return save;
    const cacheForSave = localResumeCache[save.id];
    if (!cacheForSave || typeof cacheForSave !== 'object') return save;

    const saveUpdatedAt = save.updatedAt || 0;
    for (const video of save.videos) {
      if (video.watched) continue;
      const entry = cacheForSave[video.videoId];
      if (entry && entry.updatedAt > saveUpdatedAt) {
        video.resumeTime = normalizeResumeTime(entry.seconds);
      }
    }
    return save;
  }

  async function ensureMigrated() {
    if (migrationDone) return;
    if (migrationPromise) return migrationPromise;

    migrationPromise = (async () => {
      try {
        const syncData = await chrome.storage.sync.get(SYNC_INDEX_KEY);
        if (Array.isArray(syncData[SYNC_INDEX_KEY])) {
          migrationDone = true;
          return;
        }

        const { saves: legacySaves } = await chrome.storage.local.get('saves');
        if (!Array.isArray(legacySaves) || legacySaves.length === 0) {
          await chrome.storage.sync.set({ [SYNC_INDEX_KEY]: [] });
          migrationDone = true;
          return;
        }

        const payload = {};
        const index = [];

        for (const legacy of legacySaves) {
          if (!legacy?.id || index.includes(legacy.id)) continue;
          payload[saveKey(legacy.id)] = compactSave(legacy);
          index.push(legacy.id);
        }
        payload[SYNC_INDEX_KEY] = index;

        await chrome.storage.sync.set(payload);
        await chrome.storage.local.remove('saves');
        migrationDone = true;
      } catch (error) {
        migrationPromise = null;
        throw translateSyncError(error);
      }
    })();

    return migrationPromise;
  }

  async function clearOrphanActiveSessionIfNeeded(validIdsSet) {
    const { activeSessionId = null } = await chrome.storage.local.get('activeSessionId');
    if (activeSessionId && !validIdsSet.has(activeSessionId)) {
      await chrome.storage.local.set({
        activeSessionId: null,
        pendingSeek: null
      });
    }
  }

  async function getAllSaves() {
    await ensureMigrated();

    const [{ [SYNC_INDEX_KEY]: rawIndex = [] }, { localResumeCache = {} }] =
      await Promise.all([
        chrome.storage.sync.get(SYNC_INDEX_KEY),
        chrome.storage.local.get('localResumeCache')
      ]);

    const uniqueIds = Array.from(new Set(rawIndex.filter(Boolean)));
    if (uniqueIds.length === 0) {
      await clearOrphanActiveSessionIfNeeded(new Set());
      return [];
    }

    const keys = uniqueIds.map(saveKey);
    const items = await chrome.storage.sync.get(keys);

    const saves = [];
    const cleanIndex = [];
    let hasOrphanIds = uniqueIds.length !== rawIndex.length;

    for (const id of uniqueIds) {
      const expanded = expandSave(id, items[saveKey(id)]);
      if (expanded) {
        applyLocalResumeCache(expanded, localResumeCache);
        saves.push(expanded);
        cleanIndex.push(id);
      } else {
        hasOrphanIds = true;
      }
    }

    if (hasOrphanIds) {
      try {
        await chrome.storage.sync.set({ [SYNC_INDEX_KEY]: cleanIndex });
      } catch {
        // Non-fatal index cleanup failure.
      }
    }

    await clearOrphanActiveSessionIfNeeded(new Set(cleanIndex));
    return saves;
  }

  async function getSaveById(saveId) {
    if (!saveId) return null;
    await ensureMigrated();

    const key = saveKey(saveId);
    const [syncResult, localResult] = await Promise.all([
      chrome.storage.sync.get(key),
      chrome.storage.local.get(['localResumeCache', 'activeSessionId'])
    ]);

    const expanded = expandSave(saveId, syncResult[key]);
    if (!expanded) {
      if (localResult.activeSessionId === saveId) {
        await chrome.storage.local.set({
          activeSessionId: null,
          pendingSeek: null
        });
      }
      return null;
    }

    return applyLocalResumeCache(expanded, localResult.localResumeCache);
  }

  async function putSave(save, { prependToIndex = false } = {}) {
    await ensureMigrated();

    const key = saveKey(save.id);
    const compactPayload = compactSave(save);
    const { [SYNC_INDEX_KEY]: currentIndex = [] } = await chrome.storage.sync.get(
      SYNC_INDEX_KEY
    );

    const filteredIndex = currentIndex.filter((id) => id && id !== save.id);
    const nextIndex =
      prependToIndex || !currentIndex.includes(save.id)
        ? [save.id, ...filteredIndex]
        : currentIndex;

    try {
      await chrome.storage.sync.set({
        [key]: compactPayload,
        [SYNC_INDEX_KEY]: nextIndex
      });
    } catch (error) {
      throw translateSyncError(error);
    }

    return expandSave(save.id, compactPayload);
  }

  async function deleteSaveById(saveId) {
    if (!saveId) return;
    await ensureMigrated();

    const { [SYNC_INDEX_KEY]: currentIndex = [] } = await chrome.storage.sync.get(
      SYNC_INDEX_KEY
    );
    const nextIndex = currentIndex.filter((id) => id && id !== saveId);

    try {
      await chrome.storage.sync.set({ [SYNC_INDEX_KEY]: nextIndex });
      await chrome.storage.sync.remove(saveKey(saveId));
    } catch (error) {
      throw translateSyncError(error);
    }

    const { localResumeCache = {}, activeSessionId = null } =
      await chrome.storage.local.get(['localResumeCache', 'activeSessionId']);

    const localUpdates = {};
    if (localResumeCache[saveId]) {
      delete localResumeCache[saveId];
      localUpdates.localResumeCache = localResumeCache;
    }
    if (activeSessionId === saveId) {
      localUpdates.activeSessionId = null;
      localUpdates.pendingSeek = null;
    }

    if (Object.keys(localUpdates).length > 0) {
      await chrome.storage.local.set(localUpdates);
    }
  }

  async function setCachedResumeTime(saveId, videoId, seconds) {
    if (!saveId || !videoId) return;
    const { localResumeCache = {} } = await chrome.storage.local.get('localResumeCache');
    if (!localResumeCache[saveId]) {
      localResumeCache[saveId] = {};
    }
    localResumeCache[saveId][videoId] = {
      seconds: normalizeResumeTime(seconds),
      updatedAt: Date.now()
    };
    await chrome.storage.local.set({ localResumeCache });
  }

  async function clearCachedResumeTime(saveId, videoId) {
    if (!saveId || !videoId) return;
    const { localResumeCache = {} } = await chrome.storage.local.get('localResumeCache');
    if (!localResumeCache[saveId] || !(videoId in localResumeCache[saveId])) return;

    delete localResumeCache[saveId][videoId];
    if (Object.keys(localResumeCache[saveId]).length === 0) {
      delete localResumeCache[saveId];
    }
    await chrome.storage.local.set({ localResumeCache });
  }

  async function getSyncUsage() {
    const usedBytes = await chrome.storage.sync.getBytesInUse(null);
    return {
      usedBytes,
      maxBytes: MAX_SYNC_TOTAL_BYTES
    };
  }

  globalThis.TempQueueStorage = {
    SYNC_INDEX_KEY,
    SAVE_KEY_PREFIX,
    MAX_SYNC_TOTAL_BYTES,
    normalizeResumeTime,
    ensureMigrated,
    getAllSaves,
    getSaveById,
    putSave,
    deleteSaveById,
    setCachedResumeTime,
    clearCachedResumeTime,
    getSyncUsage
  };
})();
