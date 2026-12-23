const Storage = globalThis.TempQueueStorage;

const savesListEl = document.getElementById('saves-list');
const emptyStateEl = document.getElementById('empty-state');
const saveCurrentBtn = document.getElementById('save-current-btn');
const statusBannerEl = document.getElementById('status-banner');
const syncFooterEl = document.getElementById('sync-footer');

const expandedSaveIds = new Set();
let statusTimer = null;

function showStatus(message, type = 'info') {
  if (!message) {
    statusBannerEl.classList.add('hidden');
    return;
  }

  statusBannerEl.textContent = message;
  statusBannerEl.className = 'status-banner';
  if (type === 'error') {
    statusBannerEl.classList.add('status-banner--error');
  } else if (type === 'success') {
    statusBannerEl.classList.add('status-banner--success');
  }

  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    statusBannerEl.classList.add('hidden');
  }, 4000);
}

function formatResumeTime(totalSeconds) {
  const sec = Math.floor(Number(totalSeconds) || 0);
  if (sec < 5) return '';

  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');

  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

async function getStorageState() {
  const [saves, { activeSessionId = null }] = await Promise.all([
    Storage.getAllSaves(),
    chrome.storage.local.get('activeSessionId')
  ]);
  return { saves, activeSessionId };
}

async function renderSyncUsage() {
  try {
    const { usedBytes, maxBytes } = await Storage.getSyncUsage();
    const usedKb = (usedBytes / 1024).toFixed(1).replace('.', ',');
    const maxKb = Math.round(maxBytes / 1024);
    syncFooterEl.textContent = `Sincronizado • ${usedKb} KB / ${maxKb} KB`;
  } catch {
    syncFooterEl.textContent = 'Sincronização indisponível';
  }
}

async function updateSaveName(saveId, newName) {
  const trimmed = newName.trim();
  try {
    const save = await Storage.getSaveById(saveId);
    if (!save) return;

    if (!trimmed || trimmed === save.name) {
      await render();
      return;
    }

    save.name = trimmed;
    save.updatedAt = Date.now();
    await Storage.putSave(save);
    await renderSyncUsage();
  } catch (error) {
    showStatus(error?.message || 'Erro ao renomear o save.', 'error');
    await render();
  }
}

async function deleteSave(saveId, reasonMessage) {
  try {
    expandedSaveIds.delete(saveId);
    await Storage.deleteSaveById(saveId);

    if (reasonMessage) {
      showStatus(reasonMessage, 'success');
    }
    await render();
  } catch (error) {
    showStatus(error?.message || 'Erro ao excluir o save.', 'error');
  }
}

async function toggleVideoWatched(saveId, videoId, watched) {
  try {
    const save = await Storage.getSaveById(saveId);
    if (!save) return;

    const video = save.videos.find((v) => v.videoId === videoId);
    if (!video) return;

    video.watched = watched;
    if (watched) {
      video.resumeTime = 0;
      await Storage.clearCachedResumeTime(saveId, videoId);
    }

    const allWatched = save.videos.length > 0 && save.videos.every((v) => v.watched);
    if (allWatched) {
      expandedSaveIds.delete(saveId);
      await Storage.deleteSaveById(saveId);
      showStatus(`Fila "${save.name}" concluída e removida.`, 'success');
    } else {
      save.updatedAt = Date.now();
      await Storage.putSave(save);
    }

    await render();
  } catch (error) {
    showStatus(error?.message || 'Erro ao atualizar vídeo.', 'error');
    await render();
  }
}

async function removeVideoFromSave(saveId, videoId) {
  try {
    const save = await Storage.getSaveById(saveId);
    if (!save) return;

    save.videos = save.videos.filter((v) => v.videoId !== videoId);
    await Storage.clearCachedResumeTime(saveId, videoId);

    const shouldAutoDelete =
      save.videos.length === 0 || save.videos.every((v) => v.watched);

    if (shouldAutoDelete) {
      expandedSaveIds.delete(saveId);
      await Storage.deleteSaveById(saveId);
      showStatus(`Fila "${save.name}" concluída e removida.`, 'success');
    } else {
      save.updatedAt = Date.now();
      await Storage.putSave(save);
    }

    await render();
  } catch (error) {
    showStatus(error?.message || 'Erro ao remover vídeo.', 'error');
    await render();
  }
}

async function restoreSave(saveId) {
  const response = await chrome.runtime.sendMessage({
    type: 'RESTORE_SAVE',
    saveId
  });

  if (!response?.ok) {
    showStatus(response?.error || 'Não foi possível restaurar a fila.', 'error');
    return;
  }

  window.close();
}

async function updateActiveSaveFromPopup(button) {
  if (button.disabled) return;
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = 'Atualizando...';

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'UPDATE_ACTIVE_SAVE'
    });

    if (response?.ok) {
      showStatus(`Save atualizado (${response.total} vídeos no total).`, 'success');
      await render();
    } else {
      showStatus(response?.error || 'Não foi possível atualizar o save.', 'error');
    }
  } catch {
    showStatus('Erro de comunicação com a extensão.', 'error');
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

function createVideoElement(saveId, video) {
  const item = document.createElement('div');
  item.className = 'video-item';
  if (video.watched) {
    item.classList.add('video-item--watched');
  }

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'video-checkbox';
  checkbox.checked = Boolean(video.watched);
  checkbox.title = 'Marcar como assistido';
  checkbox.addEventListener('change', () => {
    toggleVideoWatched(saveId, video.videoId, checkbox.checked);
  });

  const thumb = document.createElement('img');
  thumb.className = 'video-thumb';
  thumb.src = `https://i.ytimg.com/vi/${encodeURIComponent(video.videoId)}/mqdefault.jpg`;
  thumb.alt = video.title;
  thumb.loading = 'lazy';

  const meta = document.createElement('div');
  meta.className = 'video-meta';

  const title = document.createElement('span');
  title.className = 'video-title';
  title.textContent = video.title;
  title.title = video.title;

  meta.appendChild(title);

  const resumeLabel = !video.watched ? formatResumeTime(video.resumeTime) : '';
  if (video.channel || resumeLabel) {
    const submeta = document.createElement('div');
    submeta.className = 'video-submeta';

    if (video.channel) {
      const channel = document.createElement('span');
      channel.className = 'video-channel';
      channel.textContent = video.channel;
      submeta.appendChild(channel);
    }

    if (resumeLabel) {
      const resumeBadge = document.createElement('span');
      resumeBadge.className = 'video-resume-badge';
      resumeBadge.textContent = resumeLabel;
      resumeBadge.title = `Retomar em ${resumeLabel}`;
      submeta.appendChild(resumeBadge);
    }

    meta.appendChild(submeta);
  }

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'video-remove-btn';
  removeBtn.textContent = '✕';
  removeBtn.title = 'Remover vídeo';
  removeBtn.addEventListener('click', () => {
    removeVideoFromSave(saveId, video.videoId);
  });

  item.append(checkbox, thumb, meta, removeBtn);
  return item;
}

function createSaveCard(save, activeSessionId) {
  const isActive = save.id === activeSessionId;
  const totalCount = save.videos.length;
  const watchedCount = save.videos.filter((v) => v.watched).length;
  const progressPercent = totalCount > 0 ? Math.round((watchedCount / totalCount) * 100) : 0;
  const isExpanded = expandedSaveIds.has(save.id);

  const card = document.createElement('article');
  card.className = 'save-card';
  if (isActive) {
    card.classList.add('save-card--active');
  }

  const header = document.createElement('div');
  header.className = 'save-header';

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'save-name-input';
  nameInput.value = save.name;
  nameInput.title = 'Clique para editar o nome';
  nameInput.addEventListener('blur', () => updateSaveName(save.id, nameInput.value));
  nameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      nameInput.blur();
    } else if (event.key === 'Escape') {
      nameInput.value = save.name;
      nameInput.blur();
    }
  });

  header.appendChild(nameInput);

  if (isActive) {
    const badge = document.createElement('span');
    badge.className = 'active-badge';
    badge.textContent = 'Em reprodução';
    header.appendChild(badge);
  }

  const progressRow = document.createElement('div');
  progressRow.className = 'progress-row';

  const progressLabel = document.createElement('span');
  progressLabel.className = 'progress-label';
  progressLabel.textContent = `${watchedCount}/${totalCount} assistidos`;

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'toggle-videos-btn';
  toggleBtn.textContent = isExpanded ? 'Ocultar vídeos ▲' : `Ver vídeos (${totalCount}) ▼`;
  toggleBtn.addEventListener('click', () => {
    if (expandedSaveIds.has(save.id)) {
      expandedSaveIds.delete(save.id);
    } else {
      expandedSaveIds.add(save.id);
    }
    render();
  });

  progressRow.append(progressLabel, toggleBtn);

  const progressTrack = document.createElement('div');
  progressTrack.className = 'progress-track';
  const progressFill = document.createElement('div');
  progressFill.className = 'progress-fill';
  progressFill.style.width = `${progressPercent}%`;
  progressTrack.appendChild(progressFill);

  const actions = document.createElement('div');
  actions.className = 'save-actions';

  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'btn btn-primary';
  restoreBtn.textContent = 'Restaurar Fila';
  restoreBtn.disabled = watchedCount === totalCount;
  restoreBtn.addEventListener('click', () => restoreSave(save.id));

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'btn btn-danger';
  deleteBtn.textContent = 'Excluir Save';
  deleteBtn.addEventListener('click', () => deleteSave(save.id, 'Save excluído.'));

  actions.append(restoreBtn, deleteBtn);

  if (isActive) {
    const updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.className = 'btn btn-secondary btn-update-active';
    updateBtn.textContent = 'Atualizar com Fila Atual';
    updateBtn.addEventListener('click', () => updateActiveSaveFromPopup(updateBtn));
    actions.appendChild(updateBtn);
  }

  card.append(header, progressRow, progressTrack, actions);

  if (isExpanded) {
    const videosList = document.createElement('div');
    videosList.className = 'videos-list';
    for (const video of save.videos) {
      videosList.appendChild(createVideoElement(save.id, video));
    }
    card.appendChild(videosList);
  }

  return card;
}

async function render() {
  try {
    const { saves, activeSessionId } = await getStorageState();

    savesListEl.innerHTML = '';
    if (saves.length === 0) {
      emptyStateEl.classList.remove('hidden');
    } else {
      emptyStateEl.classList.add('hidden');
      for (const save of saves) {
        savesListEl.appendChild(createSaveCard(save, activeSessionId));
      }
    }
  } catch (error) {
    showStatus(error?.message || 'Erro ao carregar saves sincronizados.', 'error');
  }

  await renderSyncUsage();
}

saveCurrentBtn.addEventListener('click', async () => {
  if (saveCurrentBtn.disabled) return;

  saveCurrentBtn.disabled = true;
  saveCurrentBtn.textContent = 'Salvando...';

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'CAPTURE_FROM_ACTIVE_TAB'
    });

    if (response?.ok) {
      const suffix = response.truncated ? ' (limitado a 50 vídeos)' : '';
      showStatus(
        `Fila salva com ${response.save.videos.length} vídeos${suffix}.`,
        'success'
      );
      await render();
    } else {
      showStatus(response?.error || 'Não foi possível salvar a fila atual.', 'error');
    }
  } catch {
    showStatus('Erro de comunicação com a extensão.', 'error');
  } finally {
    saveCurrentBtn.disabled = false;
    saveCurrentBtn.textContent = 'Salvar Fila Atual';
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'sync') {
    render();
    return;
  }
  if (areaName === 'local' && (changes.activeSessionId || changes.localResumeCache)) {
    render();
  }
});

render();
