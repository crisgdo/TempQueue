(() => {
  const Storage = globalThis.TempQueueStorage;
  const MAX_VIDEOS_PER_SAVE = 50;
  const WATCHED_THRESHOLD = 0.85;
  const SWITCH_PROGRESS_THRESHOLD = 0.5;
  const RESUME_SYNC_INTERVAL_MS = 10000;
  const CLOUD_SYNC_DEDUPE_MS = 2000;
  const PENDING_SEEK_TTL_MS = 60000;
  const PENDING_SEEK_TIMEOUT_MS = 20000;

  const GROUP_ATTR = 'data-tempqueue-group';
  const SAVE_BTN_ATTR = 'data-tempqueue-btn';
  const UPDATE_BTN_ATTR = 'data-tempqueue-update-btn';
  const TOAST_ID = 'tempqueue-toast';

  let cachedSessionId = null;
  let hasValidActiveSession = false;
  const markedInSession = new Set();

  let activePendingSeek = null;
  let pendingSeekTimer = null;

  let currentVideoId = extractVideoIdFromUrl(window.location.href);
  let maxProgressForCurrentVideo = 0;
  let lastTimeUpdateCheck = 0;
  let lastResumeSyncTime = 0;
  let lastCloudSyncKey = '';
  let lastCloudSyncAt = 0;
  let boundVideoElement = null;
  let observerTimer = null;
  let toastTimer = null;

  function extractVideoIdFromUrl(urlString) {
    if (!urlString) return null;
    try {
      const url = new URL(urlString, window.location.origin);
      return url.searchParams.get('v');
    } catch {
      return null;
    }
  }

  function getActiveVideoElement() {
    return (
      document.querySelector('#movie_player video.html5-main-video') ||
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video')
    );
  }

  function isAdPlaying() {
    const player =
      document.querySelector('#movie_player') ||
      document.querySelector('.html5-video-player');
    if (!player) return false;
    return player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
  }

  function isElementVisible(el) {
    if (!el || el.hasAttribute('hidden')) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function showToast(message) {
    if (!message) return;

    let toast = document.getElementById(TOAST_ID);
    if (!toast) {
      toast = document.createElement('div');
      toast.id = TOAST_ID;
      toast.className = 'tempqueue-toast';
      document.body.appendChild(toast);
    }

    toast.textContent = message;
    toast.classList.add('tempqueue-toast--visible');

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('tempqueue-toast--visible');
    }, 3500);
  }

  function getVisibleQueuePanels() {
    const panels = Array.from(document.querySelectorAll('ytd-playlist-panel-renderer'));
    return panels.filter((panel) => {
      if (!isElementVisible(panel)) return false;
      return panel.querySelectorAll('ytd-playlist-panel-video-renderer').length > 0;
    });
  }

  function getCurrentPlaybackResumeTime() {
    if (isAdPlaying()) return { videoId: null, seconds: 0 };

    const video = getActiveVideoElement();
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      return { videoId: null, seconds: 0 };
    }

    const playingVideoId = extractVideoIdFromUrl(window.location.href) || currentVideoId;
    if (!playingVideoId) return { videoId: null, seconds: 0 };

    const ratio = video.currentTime / video.duration;
    if (video.currentTime > 5 && ratio < WATCHED_THRESHOLD) {
      return { videoId: playingVideoId, seconds: Math.floor(video.currentTime) };
    }

    return { videoId: playingVideoId, seconds: 0 };
  }

  function scrapeQueueFromPanel(panel) {
    if (!panel) return { videos: [], truncated: false };

    const items = panel.querySelectorAll('ytd-playlist-panel-video-renderer');
    const seen = new Set();
    const videos = [];
    const currentPlayback = getCurrentPlaybackResumeTime();

    for (const item of items) {
      const anchor = item.querySelector('a#wc-endpoint') || item.querySelector('a#thumbnail');
      const videoId = extractVideoIdFromUrl(anchor?.getAttribute('href') || anchor?.href);
      if (!videoId || seen.has(videoId)) continue;

      seen.add(videoId);
      const titleEl = item.querySelector('#video-title');
      const channelEl = item.querySelector('#byline');

      videos.push({
        videoId,
        title: titleEl?.textContent?.trim() || 'Vídeo sem título',
        channel: channelEl?.textContent?.trim() || '',
        resumeTime:
          currentPlayback.videoId === videoId ? currentPlayback.seconds : 0
      });
    }

    const truncated = videos.length > MAX_VIDEOS_PER_SAVE;
    return {
      videos: videos.slice(0, MAX_VIDEOS_PER_SAVE),
      truncated
    };
  }

  function scrapeVisibleQueue() {
    const visiblePanels = getVisibleQueuePanels();
    if (visiblePanels.length === 0) {
      return { ok: false, error: 'Nenhuma fila (Queue) ativa encontrada nesta página.' };
    }

    const result = scrapeQueueFromPanel(visiblePanels[0]);
    if (result.videos.length === 0) {
      return { ok: false, error: 'A fila atual não contém vídeos válidos.' };
    }

    return { ok: true, videos: result.videos, truncated: result.truncated };
  }

  async function handleInjectedSaveClick(button, panel) {
    if (button.disabled) return;

    const { videos, truncated } = scrapeQueueFromPanel(panel);
    if (videos.length === 0) {
      showToast('Nenhum vídeo encontrado na fila atual.');
      return;
    }

    button.disabled = true;
    button.textContent = 'Salvando...';

    try {
      const response = await chrome.runtime.sendMessage({
        type: 'SAVE_QUEUE',
        videos,
        truncated
      });

      if (response?.ok) {
        button.textContent = 'Salvo ✓';
        const suffix = truncated ? ' (limitado aos primeiros 50 vídeos)' : '';
        showToast(`Fila salva (${response.save.videos.length} vídeos)${suffix}.`);
        setTimeout(() => {
          button.textContent = 'Salvar Fila Temp';
          button.disabled = false;
        }, 1500);
      } else {
        showToast(response?.error || 'Erro ao salvar a fila.');
        button.textContent = 'Salvar Fila Temp';
        button.disabled = false;
      }
    } catch {
      showToast('Erro de comunicação com a extensão.');
      button.textContent = 'Salvar Fila Temp';
      button.disabled = false;
    }
  }

  async function handleInjectedUpdateClick(button, panel) {
    if (button.disabled) return;

    const { videos } = scrapeQueueFromPanel(panel);
    if (videos.length === 0) {
      showToast('Nenhum vídeo encontrado na fila atual.');
      return;
    }

    button.disabled = true;
    button.textContent = 'Atualizando...';

    try {
      const response = await chrome.runtime.sendMessage({
        type: 'UPDATE_ACTIVE_SAVE',
        videos
      });

      if (response?.ok) {
        button.textContent = 'Atualizado ✓';
        setTimeout(() => {
          button.textContent = 'Atualizar Save';
          button.disabled = false;
        }, 1500);
      } else {
        showToast(response?.error || 'Erro ao atualizar o save.');
        button.textContent = 'Atualizar Save';
        button.disabled = false;
      }
    } catch {
      showToast('Erro de comunicação com a extensão.');
      button.textContent = 'Atualizar Save';
      button.disabled = false;
    }
  }

  function createButton(attrName, label, title, extraClass, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute(attrName, 'true');
    button.className = extraClass
      ? `tempqueue-save-btn ${extraClass}`
      : 'tempqueue-save-btn';
    button.textContent = label;
    button.title = title;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      onClick(button);
    });
    return button;
  }

  function syncUpdateButtonInGroup(group, panel, variantClass) {
    const existingUpdateBtn = group.querySelector(`[${UPDATE_BTN_ATTR}="true"]`);

    if (!hasValidActiveSession) {
      if (existingUpdateBtn) existingUpdateBtn.remove();
      return;
    }

    if (!existingUpdateBtn) {
      const updateBtn = createButton(
        UPDATE_BTN_ATTR,
        'Atualizar Save',
        'Mesclar esta fila com o save ativo',
        `tempqueue-update-btn ${variantClass}`,
        (btn) => handleInjectedUpdateClick(btn, panel)
      );
      group.appendChild(updateBtn);
    }
  }

  function injectQueueButtons() {
    const panels = document.querySelectorAll('ytd-playlist-panel-renderer');

    for (const panel of panels) {
      const items = panel.querySelectorAll('ytd-playlist-panel-video-renderer');
      if (items.length === 0) continue;

      const miniplayer = panel.closest('ytd-miniplayer');
      if (miniplayer) {
        let group = miniplayer.querySelector(`[${GROUP_ATTR}="true"]`);
        if (!group) {
          const infoSubtitle = miniplayer.querySelector('.ytdMiniplayerInfoBarSubtitle');
          const infoContent = miniplayer.querySelector('.ytdMiniplayerInfoBarContent');
          const target = infoSubtitle || infoContent;
          if (!target) continue;

          group = document.createElement('div');
          group.setAttribute(GROUP_ATTR, 'true');
          group.className = 'tempqueue-btn-group tempqueue-btn-group--miniplayer';

          const saveBtn = createButton(
            SAVE_BTN_ATTR,
            'Salvar Fila Temp',
            'Salvar esta fila temporariamente no TempQueue',
            'tempqueue-save-btn--miniplayer',
            (btn) => handleInjectedSaveClick(btn, panel)
          );
          group.appendChild(saveBtn);

          if (infoSubtitle && infoSubtitle.parentElement) {
            infoSubtitle.insertAdjacentElement('afterend', group);
          } else {
            target.appendChild(group);
          }
        }

        syncUpdateButtonInGroup(group, panel, 'tempqueue-save-btn--miniplayer');
        continue;
      }

      const isWatchPanel = Boolean(panel.closest('ytd-watch-flexy'));
      const playlistActions = panel.querySelector('#playlist-actions');
      const useWatchLayout = isWatchPanel || Boolean(playlistActions);
      const variantClass = useWatchLayout ? 'tempqueue-save-btn--watch' : '';

      let group = panel.querySelector(`[${GROUP_ATTR}="true"]`);
      if (!group) {
        group = document.createElement('div');
        group.setAttribute(GROUP_ATTR, 'true');
        group.className = useWatchLayout
          ? 'tempqueue-btn-group tempqueue-btn-group--watch'
          : 'tempqueue-btn-group';

        const saveBtn = createButton(
          SAVE_BTN_ATTR,
          'Salvar Fila Temp',
          'Salvar esta fila temporariamente no TempQueue',
          variantClass,
          (btn) => handleInjectedSaveClick(btn, panel)
        );
        group.appendChild(saveBtn);

        if (playlistActions && playlistActions.parentElement) {
          playlistActions.insertAdjacentElement('afterend', group);
        } else {
          const fallbackHeader =
            panel.querySelector('#header-contents') ||
            panel.querySelector('.header.style-scope.ytd-playlist-panel-renderer') ||
            panel.querySelector('.header') ||
            panel.querySelector('#header-top-row') ||
            panel.querySelector('#header');
          if (!fallbackHeader) continue;
          fallbackHeader.appendChild(group);
        }
      } else if (
        playlistActions &&
        playlistActions.parentElement &&
        playlistActions.nextElementSibling !== group
      ) {
        group.classList.add('tempqueue-btn-group--watch');
        const saveBtn = group.querySelector(`[${SAVE_BTN_ATTR}="true"]`);
        if (saveBtn) saveBtn.classList.add('tempqueue-save-btn--watch');
        const updateBtn = group.querySelector(`[${UPDATE_BTN_ATTR}="true"]`);
        if (updateBtn) updateBtn.classList.add('tempqueue-save-btn--watch');
        playlistActions.insertAdjacentElement('afterend', group);
      }

      const activeVariantClass = group.classList.contains('tempqueue-btn-group--watch')
        ? 'tempqueue-save-btn--watch'
        : '';
      syncUpdateButtonInGroup(group, panel, activeVariantClass);
    }
  }

  function clearPendingSeekTimer() {
    if (pendingSeekTimer) {
      clearInterval(pendingSeekTimer);
      pendingSeekTimer = null;
    }
  }

  async function clearPendingSeekStorage() {
    activePendingSeek = null;
    clearPendingSeekTimer();
    try {
      await chrome.storage.local.set({ pendingSeek: null });
    } catch {
      // Ignore storage errors.
    }
  }

  function tryApplyPendingSeek() {
    if (!activePendingSeek) return;

    if (Date.now() - (activePendingSeek.createdAt || 0) > PENDING_SEEK_TTL_MS) {
      clearPendingSeekStorage();
      return;
    }

    const activeVideoId = extractVideoIdFromUrl(window.location.href) || currentVideoId;
    if (!activeVideoId || activePendingSeek.videoId !== activeVideoId) {
      return;
    }

    clearPendingSeekTimer();
    const startedAt = Date.now();

    pendingSeekTimer = setInterval(() => {
      if (!activePendingSeek || activePendingSeek.videoId !== activeVideoId) {
        clearPendingSeekTimer();
        return;
      }

      if (Date.now() - startedAt > PENDING_SEEK_TIMEOUT_MS) {
        clearPendingSeekStorage();
        return;
      }

      if (isAdPlaying()) return;

      const video = getActiveVideoElement();
      if (!video || video.readyState < 1) return;
      if (!Number.isFinite(video.duration) || video.duration <= activePendingSeek.seconds + 2) {
        return;
      }

      video.currentTime = activePendingSeek.seconds;
      clearPendingSeekStorage();
    }, 250);
  }

  async function syncSessionState() {
    try {
      const { activeSessionId = null, pendingSeek = null } =
        await chrome.storage.local.get(['activeSessionId', 'pendingSeek']);

      if (activeSessionId !== cachedSessionId) {
        cachedSessionId = activeSessionId;
        markedInSession.clear();
      }

      const activeSave = activeSessionId
        ? await Storage.getSaveById(activeSessionId)
        : null;

      hasValidActiveSession = Boolean(activeSave);
      if (!activeSave && activeSessionId) {
        cachedSessionId = null;
        markedInSession.clear();
      }

      if (pendingSeek && Date.now() - (pendingSeek.createdAt || 0) > PENDING_SEEK_TTL_MS) {
        await clearPendingSeekStorage();
      } else {
        activePendingSeek = pendingSeek;
        tryApplyPendingSeek();
      }

      return cachedSessionId;
    } catch {
      return null;
    }
  }

  function isPendingSeekBlockingResumeSync(videoId) {
    return Boolean(
      activePendingSeek &&
        activePendingSeek.videoId === videoId &&
        Date.now() - (activePendingSeek.createdAt || 0) <= PENDING_SEEK_TTL_MS
    );
  }

  async function syncCurrentResumeTime(syncToCloud = false) {
    if (!hasValidActiveSession || isAdPlaying()) return;

    const now = Date.now();
    if (!syncToCloud && now - lastResumeSyncTime < RESUME_SYNC_INTERVAL_MS) return;

    const video = getActiveVideoElement();
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;

    const activeVideoId = extractVideoIdFromUrl(window.location.href) || currentVideoId;
    if (!activeVideoId || markedInSession.has(activeVideoId)) return;
    if (isPendingSeekBlockingResumeSync(activeVideoId)) return;

    const ratio = video.currentTime / video.duration;
    if (ratio >= WATCHED_THRESHOLD) return;

    const seconds = video.currentTime >= 5 ? Math.floor(video.currentTime) : 0;

    if (syncToCloud) {
      const cloudKey = `${activeVideoId}:${seconds}`;
      if (cloudKey === lastCloudSyncKey && now - lastCloudSyncAt < CLOUD_SYNC_DEDUPE_MS) {
        return;
      }
      lastCloudSyncKey = cloudKey;
      lastCloudSyncAt = now;
    }

    lastResumeSyncTime = now;

    try {
      await chrome.runtime.sendMessage({
        type: 'UPDATE_RESUME_TIME',
        videoId: activeVideoId,
        seconds,
        syncToCloud
      });
    } catch {
      // Ignore transient communication errors.
    }
  }

  async function markVideoAsWatched(videoId) {
    if (!videoId) return;

    const sessionId = await syncSessionState();
    if (!sessionId || markedInSession.has(videoId)) return;

    markedInSession.add(videoId);
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'MARK_VIDEO_WATCHED',
        videoId
      });

      if (!response?.ok) {
        markedInSession.delete(videoId);
      }
    } catch {
      markedInSession.delete(videoId);
    }
  }

  async function handlePotentialVideoSwitch() {
    const newVideoId = extractVideoIdFromUrl(window.location.href);
    if (!newVideoId || newVideoId === currentVideoId) return;

    const previousVideoId = currentVideoId;
    const previousMaxProgress = maxProgressForCurrentVideo;

    currentVideoId = newVideoId;
    maxProgressForCurrentVideo = 0;
    lastResumeSyncTime = 0;

    tryApplyPendingSeek();

    if (!previousVideoId || previousMaxProgress < SWITCH_PROGRESS_THRESHOLD) {
      return;
    }

    const sessionId = await syncSessionState();
    if (!sessionId || markedInSession.has(previousVideoId)) return;

    try {
      const activeSave = await Storage.getSaveById(sessionId);
      if (!activeSave) return;

      const prevIndex = activeSave.videos.findIndex((v) => v.videoId === previousVideoId);
      const nextIndex = activeSave.videos.findIndex((v) => v.videoId === newVideoId);

      if (prevIndex !== -1 && nextIndex !== -1 && nextIndex > prevIndex) {
        await markVideoAsWatched(previousVideoId);
      }
    } catch {
      // Ignore storage read errors during navigation.
    }
  }

  function onVideoTimeUpdate(event) {
    const now = Date.now();
    if (now - lastTimeUpdateCheck < 1000) return;
    lastTimeUpdateCheck = now;

    if (isAdPlaying()) return;

    const video = event.currentTarget;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;

    const ratio = video.currentTime / video.duration;
    if (ratio > maxProgressForCurrentVideo) {
      maxProgressForCurrentVideo = ratio;
    }

    if (ratio >= WATCHED_THRESHOLD) {
      const activeVideoId = extractVideoIdFromUrl(window.location.href) || currentVideoId;
      markVideoAsWatched(activeVideoId);
      return;
    }

    syncCurrentResumeTime(false);
  }

  function onVideoPause() {
    syncCurrentResumeTime(true);
  }

  function onVideoEnded() {
    if (isAdPlaying()) return;
    const activeVideoId = extractVideoIdFromUrl(window.location.href) || currentVideoId;
    markVideoAsWatched(activeVideoId);
  }

  function attachVideoListeners() {
    const video = getActiveVideoElement();
    if (!video || video === boundVideoElement) return;

    if (boundVideoElement) {
      boundVideoElement.removeEventListener('timeupdate', onVideoTimeUpdate);
      boundVideoElement.removeEventListener('pause', onVideoPause);
      boundVideoElement.removeEventListener('ended', onVideoEnded);
    }

    boundVideoElement = video;
    boundVideoElement.addEventListener('timeupdate', onVideoTimeUpdate);
    boundVideoElement.addEventListener('pause', onVideoPause);
    boundVideoElement.addEventListener('ended', onVideoEnded);
  }

  function refreshDomHooks() {
    injectQueueButtons();
    attachVideoListeners();
    handlePotentialVideoSwitch();
  }

  function scheduleDomRefresh() {
    if (observerTimer) clearTimeout(observerTimer);
    observerTimer = setTimeout(refreshDomHooks, 250);
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local') {
      if (changes.activeSessionId) {
        syncSessionState().then(() => {
          injectQueueButtons();
        });
      } else if (changes.pendingSeek) {
        activePendingSeek = changes.pendingSeek.newValue || null;
        tryApplyPendingSeek();
      }
      return;
    }

    if (areaName === 'sync') {
      const hasSaveChanges = Object.keys(changes).some(
        (key) => key === Storage.SYNC_INDEX_KEY || key.startsWith(Storage.SAVE_KEY_PREFIX)
      );
      if (hasSaveChanges) {
        syncSessionState().then(() => {
          injectQueueButtons();
        });
      }
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'SCRAPE_QUEUE') {
      sendResponse(scrapeVisibleQueue());
      return false;
    }

    if (message?.type === 'SHOW_TOAST') {
      showToast(message.message);
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  window.addEventListener('yt-navigate-finish', () => {
    handlePotentialVideoSwitch();
    syncSessionState();
    scheduleDomRefresh();
  });

  window.addEventListener('pagehide', () => {
    syncCurrentResumeTime(true);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      syncCurrentResumeTime(true);
    }
  });

  const observer = new MutationObserver(scheduleDomRefresh);
  observer.observe(document.body, { childList: true, subtree: true });

  syncSessionState().then(refreshDomHooks);
})();
