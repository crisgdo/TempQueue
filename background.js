importScripts('storage.js');

const MAX_VIDEOS_PER_SAVE = 50;
const Storage = globalThis.TempQueueStorage;

function formatSaveName(timestamp) {
  const date = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, '0');
  const day = pad(date.getDate());
  const month = pad(date.getMonth() + 1);
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  return `Fila de ${day}/${month} - ${hours}:${minutes}`;
}

async function flashErrorBadge(text = '!') {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#ff0000' });
    await chrome.action.setBadgeText({ text });
    setTimeout(async () => {
      try {
        await chrome.action.setBadgeText({ text: '' });
      } catch {
        // Ignore if service worker suspended.
      }
    }, 3000);
  } catch {
    // Ignore badge API errors.
  }
}

async function sendToastToTab(tabId, message) {
  if (!tabId || !message) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'SHOW_TOAST', message });
  } catch {
    // Tab may have closed or not have content script active.
  }
}

/**
 * Persists a new queue save in chrome.storage.sync, enforcing the 50-video limit.
 */
async function createSave(rawVideos) {
  const now = Date.now();
  const newSave = {
    id: `save_${now}_${Math.random().toString(36).slice(2, 8)}`,
    name: formatSaveName(now),
    createdAt: now,
    updatedAt: now,
    videos: rawVideos.slice(0, MAX_VIDEOS_PER_SAVE).map((video) => ({
      videoId: video.videoId,
      title: video.title || 'Vídeo sem título',
      channel: video.channel || '',
      watched: false,
      resumeTime: Storage.normalizeResumeTime(video.resumeTime)
    }))
  };

  return Storage.putSave(newSave, { prependToIndex: true });
}

/**
 * Scrapes the active YouTube tab queue.
 */
async function scrapeActiveYouTubeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.id || !tab.url || !tab.url.startsWith('https://www.youtube.com/')) {
    return {
      ok: false,
      disconnected: false,
      tabId: tab?.id || null,
      error: 'Abra uma aba do YouTube com uma fila ativa para salvar.'
    };
  }

  let response;
  try {
    response = await chrome.tabs.sendMessage(tab.id, { type: 'SCRAPE_QUEUE' });
  } catch {
    return {
      ok: false,
      disconnected: true,
      tabId: tab.id,
      error: 'Não foi possível ler a página. Recarregue a aba do YouTube e tente novamente.'
    };
  }

  if (!response?.ok || !Array.isArray(response.videos) || response.videos.length === 0) {
    return {
      ok: false,
      disconnected: false,
      tabId: tab.id,
      error: response?.error || 'Nenhuma fila (Queue) ativa encontrada nesta página.'
    };
  }

  return {
    ok: true,
    tabId: tab.id,
    videos: response.videos,
    truncated: Boolean(response.truncated)
  };
}

async function handleCaptureFromActiveTab() {
  const scraped = await scrapeActiveYouTubeTab();
  if (!scraped.ok) {
    return { ok: false, error: scraped.error };
  }

  const save = await createSave(scraped.videos);
  return {
    ok: true,
    save,
    truncated: scraped.truncated
  };
}

/**
 * Merges captured queue videos into the active save while preserving watched progress.
 */
async function mergeActiveSave(rawVideos, senderTabId) {
  const { activeSessionId = null } = await chrome.storage.local.get('activeSessionId');

  if (!activeSessionId) {
    return { ok: false, error: 'Nenhuma sessão ativa encontrada para atualizar.' };
  }

  const save = await Storage.getSaveById(activeSessionId);
  if (!save) {
    return { ok: false, error: 'Save ativo não encontrado.' };
  }

  const existingById = new Map();
  const watchedList = [];

  for (const video of save.videos) {
    existingById.set(video.videoId, video);
    if (video.watched) {
      watchedList.push({
        videoId: video.videoId,
        title: video.title || 'Vídeo sem título',
        channel: video.channel || '',
        watched: true,
        resumeTime: 0
      });
    }
  }

  const seenCurrent = new Set();
  const currentQueueList = [];

  for (const captured of rawVideos) {
    if (!captured?.videoId || seenCurrent.has(captured.videoId)) continue;
    seenCurrent.add(captured.videoId);

    const existing = existingById.get(captured.videoId);
    if (existing?.watched) {
      continue;
    }

    const capturedTime = Storage.normalizeResumeTime(captured.resumeTime);
    const existingTime = Storage.normalizeResumeTime(existing?.resumeTime);
    const resumeTime = capturedTime >= 5 ? capturedTime : existingTime;

    currentQueueList.push({
      videoId: captured.videoId,
      title: captured.title || existing?.title || 'Vídeo sem título',
      channel: captured.channel || existing?.channel || '',
      watched: false,
      resumeTime
    });
  }

  const cappedCurrent = currentQueueList.slice(0, MAX_VIDEOS_PER_SAVE);
  const remainingSlots = Math.max(0, MAX_VIDEOS_PER_SAVE - cappedCurrent.length);
  const preservedWatched = remainingSlots > 0 ? watchedList.slice(-remainingSlots) : [];
  const mergedVideos = [...preservedWatched, ...cappedCurrent];

  save.videos = mergedVideos;
  save.updatedAt = Date.now();
  const saved = await Storage.putSave(save);

  await sendToastToTab(
    senderTabId,
    `Save atualizado (${mergedVideos.length} vídeos no total).`
  );

  return {
    ok: true,
    save: saved,
    total: mergedVideos.length
  };
}

/**
 * Sets local activeSessionId, schedules pendingSeek if needed, and opens/redirects YouTube.
 */
async function handleRestoreSave(saveId) {
  const save = await Storage.getSaveById(saveId);

  if (!save) {
    return { ok: false, error: 'Save não encontrado.' };
  }

  const unwatchedVideos = save.videos
    .filter((video) => !video.watched)
    .slice(0, MAX_VIDEOS_PER_SAVE);

  if (unwatchedVideos.length === 0) {
    return { ok: false, error: 'Todos os vídeos deste save já foram assistidos.' };
  }

  const firstWithResume = unwatchedVideos.find(
    (video) => Storage.normalizeResumeTime(video.resumeTime) >= 5
  );

  const pendingSeek = firstWithResume
    ? {
        videoId: firstWithResume.videoId,
        seconds: Storage.normalizeResumeTime(firstWithResume.resumeTime),
        createdAt: Date.now()
      }
    : null;

  await chrome.storage.local.set({
    activeSessionId: save.id,
    pendingSeek
  });

  const unwatchedIds = unwatchedVideos.map((video) => video.videoId);
  const restoreUrl = `https://www.youtube.com/watch_videos?video_ids=${unwatchedIds.join(',')}`;
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (activeTab?.id && activeTab.url?.startsWith('https://www.youtube.com/')) {
    await chrome.tabs.update(activeTab.id, { url: restoreUrl });
  } else {
    await chrome.tabs.create({ url: restoreUrl });
  }

  return { ok: true };
}

/**
 * Updates resumeTime locally and optionally flushes it to chrome.storage.sync.
 */
async function handleUpdateResumeTime(videoId, seconds, syncToCloud = false) {
  if (!videoId) return { ok: false };

  const { activeSessionId = null } = await chrome.storage.local.get('activeSessionId');
  if (!activeSessionId) {
    return { ok: false, reason: 'no_active_session' };
  }

  const nextSeconds = Storage.normalizeResumeTime(seconds);

  if (!syncToCloud) {
    await Storage.setCachedResumeTime(activeSessionId, videoId, nextSeconds);
    return { ok: true, synced: false };
  }

  const saveKey = `${Storage.SAVE_KEY_PREFIX}${activeSessionId}`;
  const syncResult = await chrome.storage.sync.get(saveKey);
  const rawSave = syncResult[saveKey];
  if (!rawSave) {
    await chrome.storage.local.set({ activeSessionId: null, pendingSeek: null });
    return { ok: false, reason: 'session_not_found' };
  }

  const save = await Storage.getSaveById(activeSessionId);
  if (!save) return { ok: false, reason: 'session_not_found' };

  const video = save.videos.find((item) => item.videoId === videoId);
  if (!video || video.watched) return { ok: false };

  // Avoid redundant sync write if the stored sync value already matches.
  const rawVideos = Array.isArray(rawSave.v) ? rawSave.v : rawSave.videos || [];
  const rawVideo = rawVideos.find((v) => (v.i ?? v.videoId) === videoId);
  const currentSyncSeconds = Storage.normalizeResumeTime(rawVideo?.r ?? rawVideo?.resumeTime);
  if (currentSyncSeconds === nextSeconds) {
    await Storage.setCachedResumeTime(activeSessionId, videoId, nextSeconds);
    return { ok: true, synced: false, unchanged: true };
  }

  video.resumeTime = nextSeconds;
  save.updatedAt = Date.now();
  await Storage.putSave(save);
  await Storage.clearCachedResumeTime(activeSessionId, videoId);
  return { ok: true, synced: true };
}

/**
 * Marks a video as watched in the active session and auto-deletes the save when complete.
 */
async function handleMarkVideoWatched(videoId, senderTabId) {
  if (!videoId) return { ok: false };

  const { activeSessionId = null } = await chrome.storage.local.get('activeSessionId');
  if (!activeSessionId) {
    return { ok: false, reason: 'no_active_session' };
  }

  const save = await Storage.getSaveById(activeSessionId);
  if (!save) {
    return { ok: false, reason: 'session_not_found' };
  }

  let updated = false;
  for (const video of save.videos) {
    if (video.videoId === videoId && !video.watched) {
      video.watched = true;
      video.resumeTime = 0;
      updated = true;
    }
  }

  if (!updated) {
    return { ok: true, changed: false, completed: false };
  }

  await Storage.clearCachedResumeTime(activeSessionId, videoId);

  const allWatched = save.videos.length > 0 && save.videos.every((video) => video.watched);

  if (allWatched) {
    await Storage.deleteSaveById(save.id);
    await sendToastToTab(senderTabId, `Fila "${save.name}" concluída e removida.`);
    return { ok: true, changed: true, completed: true };
  }

  save.updatedAt = Date.now();
  await Storage.putSave(save);
  return { ok: true, changed: true, completed: false };
}

chrome.runtime.onInstalled.addListener(() => {
  Storage.ensureMigrated().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  Storage.ensureMigrated().catch(() => {});
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'save-or-update-queue') return;

  try {
    const scraped = await scrapeActiveYouTubeTab();
    if (!scraped.ok) {
      if (scraped.disconnected || !scraped.tabId) {
        await flashErrorBadge('!');
      } else {
        await sendToastToTab(scraped.tabId, scraped.error);
      }
      return;
    }

    const { activeSessionId = null } = await chrome.storage.local.get('activeSessionId');
    const activeSave = activeSessionId
      ? await Storage.getSaveById(activeSessionId)
      : null;

    const hasOverlap =
      activeSave &&
      scraped.videos.some((captured) =>
        activeSave.videos.some((existing) => existing.videoId === captured.videoId)
      );

    if (hasOverlap) {
      await mergeActiveSave(scraped.videos, scraped.tabId);
    } else {
      const save = await createSave(scraped.videos);
      const suffix = scraped.truncated ? ' (limitado a 50 vídeos)' : '';
      await sendToastToTab(
        scraped.tabId,
        `Fila salva (${save.videos.length} vídeos)${suffix}.`
      );
    }
  } catch (error) {
    await flashErrorBadge('!');
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && tab.url?.startsWith('https://www.youtube.com/')) {
      await sendToastToTab(tab.id, error?.message || 'Erro ao salvar na nuvem.');
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'SAVE_QUEUE': {
          if (!Array.isArray(message.videos) || message.videos.length === 0) {
            sendResponse({ ok: false, error: 'A fila atual está vazia.' });
            return;
          }
          const save = await createSave(message.videos);
          sendResponse({
            ok: true,
            save,
            truncated: Boolean(message.truncated)
          });
          return;
        }

        case 'CAPTURE_FROM_ACTIVE_TAB': {
          sendResponse(await handleCaptureFromActiveTab());
          return;
        }

        case 'UPDATE_ACTIVE_SAVE': {
          if (Array.isArray(message.videos) && message.videos.length > 0) {
            sendResponse(await mergeActiveSave(message.videos, sender?.tab?.id));
            return;
          }
          const scraped = await scrapeActiveYouTubeTab();
          if (!scraped.ok) {
            sendResponse({ ok: false, error: scraped.error });
            return;
          }
          sendResponse(await mergeActiveSave(scraped.videos, scraped.tabId));
          return;
        }

        case 'RESTORE_SAVE': {
          sendResponse(await handleRestoreSave(message.saveId));
          return;
        }

        case 'UPDATE_RESUME_TIME': {
          sendResponse(
            await handleUpdateResumeTime(
              message.videoId,
              message.seconds,
              Boolean(message.syncToCloud)
            )
          );
          return;
        }

        case 'MARK_VIDEO_WATCHED': {
          sendResponse(await handleMarkVideoWatched(message.videoId, sender?.tab?.id));
          return;
        }

        default:
          sendResponse({ ok: false, error: 'Ação desconhecida.' });
      }
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || 'Erro interno na extensão.' });
    }
  })();

  return true;
});
