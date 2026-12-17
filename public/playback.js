const byId = id => document.getElementById(id);
const daySeconds = 86_400;
const dayMs = daySeconds * 1000;
const dayFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
});
const monthFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function clock(value, showSeconds = true) {
  const second = clamp(Math.floor(value), 0, daySeconds);
  const fields = [Math.floor(second / 3600), Math.floor(second / 60) % 60];
  if (showSeconds) fields.push(second % 60);
  return fields.map(field => String(field).padStart(2, '0')).join(':');
}

function recordingSpans(segments) {
  const spans = [];
  for (const clip of segments) {
    const last = spans.at(-1);
    if (last && clip.start <= last.end + 500) last.end = Math.max(last.end, clip.end);
    else spans.push({ start: clip.start, end: clip.end });
  }
  return spans;
}

function estimateSelection(segments, start, end) {
  let through = start;
  let duration = 0;
  let bytes = 0;
  for (const clip of segments) {
    if (clip.start >= end) break;
    const countFrom = Math.max(clip.start, through);
    const countTo = Math.min(clip.end, end);
    if (countTo <= countFrom) continue;
    const span = countTo - countFrom;
    duration += span;
    bytes += (clip.size ?? 0) * span / (clip.end - clip.start);
    through = countTo;
  }
  return { duration, bytes };
}

export function createRegionTools(prefix, { onChange, onSelect } = {}) {
  const view = byId(`${prefix}-view`);
  const picture = byId(`${prefix}-picture`);
  const select = byId(`${prefix}-select-region`);
  const tools = byId(`${prefix}-region-tools`);
  const frame = byId(`${prefix}-region-frame`);
  const input = byId(`${prefix}-region-size`);
  const value = byId(`${prefix}-region-percent`);
  const zoom = byId(`${prefix}-region-zoom`);
  let media;
  let aspect = 16 / 9;
  let region;
  let drag;
  let zoomed = false;

  function fit() {
    if (!view.clientWidth || !view.clientHeight) return;
    const width = Math.min(view.clientWidth, view.clientHeight * aspect);
    picture.style.width = width + 'px';
    picture.style.height = width / aspect + 'px';
  }

  function render() {
    select.hidden = Boolean(region);
    select.disabled = !media;
    tools.hidden = !region;
    frame.hidden = !region || zoomed || !media;
    zoom.disabled = !media;
    picture.classList.toggle('region-zoomed', zoomed);
    if (!region) return;
    const { x, y, size } = region;
    frame.style.left = 100 * x + '%';
    frame.style.top = 100 * y + '%';
    frame.style.width = frame.style.height = size + '%';
    picture.style.setProperty('--region-scale', 100 / size);
    picture.style.setProperty('--region-x', -100 * x + '%');
    picture.style.setProperty('--region-y', -100 * y + '%');
    input.value = size;
    value.textContent = size + '%';
    input.setAttribute('aria-valuetext', size + '%');
    zoom.textContent = zoomed ? 'Показать рамку' : 'Увеличить';
  }

  function change(size, x, y) {
    const edge = 1 - size / 100;
    region = { size, x: clamp(x, 0, edge), y: clamp(y, 0, edge) };
    render();
    onChange?.();
  }

  const observer = new ResizeObserver(fit);
  observer.observe(view);
  select.addEventListener('click', () => {
    onSelect?.();
    change(50, .25, .25);
    frame.focus();
  });
  input.addEventListener('input', () => {
    const size = input.valueAsNumber;
    const shift = (region.size - size) / 200;
    change(size, region.x + shift, region.y + shift);
  });
  zoom.addEventListener('click', () => {
    zoomed = !zoomed;
    render();
  });
  function reset() {
    region = drag = undefined;
    zoomed = false;
    render();
  }
  byId(`${prefix}-region-cancel`).addEventListener('click', () => {
    reset();
    onChange?.();
    select.focus();
  });
  frame.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !region) return;
    event.preventDefault();
    frame.focus({ preventScroll: true });
    frame.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, region };
  });
  frame.addEventListener('pointermove', event => {
    if (!region || drag?.id !== event.pointerId) return;
    const { width, height } = picture.getBoundingClientRect();
    if (!width || !height) return;
    change(region.size, drag.region.x + (event.clientX - drag.x) / width,
      drag.region.y + (event.clientY - drag.y) / height);
  });
  frame.addEventListener('lostpointercapture', () => { drag = undefined; });
  frame.addEventListener('keydown', event => {
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!region || !direction) return;
    event.preventDefault();
    const step = event.shiftKey ? .05 : .01;
    change(region.size, region.x + direction[0] * step, region.y + direction[1] * step);
  });

  return {
    area: () => region,
    reset,
    showMedia(next) {
      const width = next?.videoWidth ?? next?.naturalWidth;
      const height = next?.videoHeight ?? next?.naturalHeight;
      const ratio = width && height ? width / height : 16 / 9;
      if (media === next && aspect === ratio) return;
      media = next;
      aspect = ratio;
      fit();
      render();
    },
  };
}

export function createArchivePlayer({ api, exportRange, formatVideoDuration, formatSize, renderExportProgress, getArchiveScope }) {
  const playButton = byId('archive-play');
  const speed = byId('archive-speed');
  const timeline = byId('archive-position');
  const scale = byId('timeline-scale');
  const track = byId('archive-track');
  const previousWindow = byId('timeline-prev');
  const nextWindow = byId('timeline-next');
  const startButton = byId('archive-start');
  const endButton = byId('archive-end');
  const clearButton = byId('archive-clear');
  const exportButton = byId('archive-export');
  const download = byId('archive-download');
  const slots = ['archive-video', 'archive-video-next'].map(id => ({ video: byId(id), clip: undefined }));
  const calendar = byId('archive-calendar');
  const calendarToggle = byId('archive-date-toggle');
  const calendarPanel = byId('archive-calendar-panel');
  const calendarDays = byId('calendar-days');
  const calendarNext = byId('calendar-next');
  let opened = false;
  let dayRequest = 0;
  let monthRequest = 0;
  let selectedDate;
  let calendarMonth;
  let day;
  let spans = [];
  let active;
  let pending;
  let running = false;
  let refreshing = false;
  let refreshVersion = 0;
  let retriedClip;
  let cursor = 0;
  let dragging = false;
  let follow = true;
  let left = 0;
  let from;
  let to;
  let exportId;
  let exporting = false;
  let exportError = '';
  let exportState = {};
  const regionTools = createRegionTools('archive', {
    onChange() {
      clearExport();
      renderSelection();
    },
    onSelect() {
      running = false;
      active?.video.pause();
      showPlayButton();
    },
  });

  const width = () => Number(scale.value);
  const dayEnd = () => day.start + dayMs;
  const secondsAt = timestamp => (timestamp - day.start) / 1000;
  const timeAt = seconds => day.start + seconds * 1000;
  const nextClip = seconds => day?.segments.find(clip => secondsAt(clip.end) > seconds);
  const followingClip = clip => day.segments.find(item => item.id !== clip.id
    && item.start >= clip.start && item.end > clip.end);
  const dateLabel = date => date.split('-').reverse().join('.');
  const percent = seconds => (seconds - left) * 100 / width();

  function status(text = '') {
    const message = byId('archive-playback-status');
    if (message.textContent !== text) message.textContent = text;
    message.hidden = !text;
  }

  function showCursor() {
    const shown = clamp(cursor, left, left + width());
    timeline.value = Math.floor(shown);
    timeline.classList.toggle('outside-window', shown !== cursor);
    timeline.setAttribute('aria-valuetext', clock(shown));
    byId('archive-clock').textContent = day?.segments.length ? clock(cursor) : '—';
  }

  function showMarks() {
    const right = left + width();
    for (const [id, point] of [['timeline-start-mark', from], ['timeline-end-mark', to]]) {
      const pin = byId(id);
      pin.hidden = point === undefined || point < left || point > right;
      if (!pin.hidden) pin.style.left = percent(point) + '%';
    }
    const selection = byId('archive-selection');
    const start = Math.max(left, from);
    const end = Math.min(right, to);
    selection.hidden = !(end > start);
    if (!selection.hidden) {
      selection.style.left = percent(start) + '%';
      selection.style.width = percent(end) - percent(start) + '%';
    }
  }

  function drawTimeline() {
    const range = width();
    const right = left + range;
    timeline.min = left;
    timeline.max = right;
    scale.disabled = timeline.disabled = !day?.segments.length;
    previousWindow.disabled = timeline.disabled || left === 0;
    nextWindow.disabled = timeline.disabled || right >= daySeconds;
    const marks = [];
    for (const span of spans) {
      const start = Math.max(left, secondsAt(span.start));
      const end = Math.min(right, secondsAt(span.end));
      if (end <= start) continue;
      const mark = document.createElement('span');
      mark.style.left = percent(start) + '%';
      mark.style.width = percent(end) - percent(start) + '%';
      marks.push(mark);
    }
    track.replaceChildren(...marks);
    byId('timeline-ticks').replaceChildren(...Array.from({ length: 5 }, (_, index) => {
      const tick = document.createElement('span');
      tick.textContent = clock(left + range * index / 4, range < 900);
      return tick;
    }));
    showMarks();
    showCursor();
  }

  function showTime(seconds) {
    cursor = clamp(Math.floor(seconds), 0, daySeconds);
    if (follow && (cursor < left || cursor > left + width())) {
      left = clamp(Math.floor(cursor - width() / 4), 0, daySeconds - width());
      drawTimeline();
    } else {
      showCursor();
    }
  }

  function showPlayButton() {
    playButton.textContent = running ? 'Пауза' : 'Пуск';
    playButton.disabled = !running && !nextClip(cursor);
  }

  function renderSelection(nextExport = exportState) {
    exportState = nextExport;
    const hasRecords = Boolean(day?.segments.length);
    startButton.disabled = endButton.disabled = !hasRecords;
    startButton.textContent = from === undefined ? 'Отметить начало' : 'Начало ' + clock(from);
    endButton.textContent = to === undefined ? 'Отметить конец' : 'Конец ' + clock(to);
    clearButton.hidden = from === undefined && to === undefined;
    const result = exportId && exportState.current?.id === exportId ? exportState.current : null;
    const requested = exporting || exportState.working;
    const prepared = result?.state === 'ready';
    exportButton.hidden = prepared;
    exportButton.disabled = !hasRecords || !(to > from) || Boolean(exportState.blocked);
    exportButton.textContent = requested ? 'Готовим фрагмент…' : 'Подготовить фрагмент';
    download.hidden = !prepared;
    if (prepared) download.href = '/api/download?id=' + encodeURIComponent(result.id);
    renderExportProgress('archive-export-progress', requested, exportState.current?.progress);
    const estimate = byId('archive-selection-estimate');
    const selection = day && to > from ? estimateSelection(day.segments, timeAt(from), timeAt(to)) : null;
    const ratio = exportState.sizeRatio;
    const region = regionTools.area();
    let summary = '';
    if (selection?.duration) {
      summary = '≈ ' + formatVideoDuration(selection.duration) + ' записи';
      if ((to - from) * 1000 - selection.duration >= 1000) summary += ' из ' + formatVideoDuration((to - from) * 1000);
      if (selection.bytes > 0) {
        const area = region ? (region.size / 100) ** 2 : 1;
        summary += ratio ? ' · MP4 ≈ ' + formatSize(selection.bytes * ratio * area)
          : ' · ≈ ' + formatSize(selection.bytes) + ' в архиве';
      }
    } else if (selection) {
      summary = 'В интервале пока нет завершённой записи.';
    }
    if (estimate.textContent !== summary) estimate.textContent = summary;
    estimate.title = ratio ? (region
      ? 'Размер MP4 оценён по предыдущей выгрузке и площади выделения. Точный размер виден после подготовки.'
      : 'Размер MP4 оценён по предыдущей выгрузке. Точный размер виден после подготовки.')
      : 'Размер исходных файлов. Точный размер MP4 виден после подготовки.';
    estimate.hidden = !summary;
    const feedback = byId('archive-export-status');
    const text = exportError || (from !== undefined && to !== undefined && to <= from
      ? 'Конец должен быть позже начала.'
      : (result?.state === 'error' ? result.message : exportState.messageFor?.(result))) || '';
    if (feedback.textContent !== text) feedback.textContent = text;
    feedback.hidden = !text;
    showMarks();
  }

  function resetSlot(slot) {
    slot.clip = undefined;
    slot.video.pause();
    slot.video.classList.remove('playback-visible');
    if (slot.video.hasAttribute('src')) {
      slot.video.removeAttribute('src');
      slot.video.load();
    }
  }

  function stopMedia() {
    running = false;
    refreshing = false;
    refreshVersion++;
    retriedClip = undefined;
    pending = undefined;
    active = undefined;
    dragging = false;
    regionTools.reset();
    regionTools.showMedia();
    slots.forEach(resetSlot);
  }

  function changeSource(slot, clip) {
    slot.clip = clip;
    slot.video.defaultPlaybackRate = Number(speed.value);
    slot.video.src = '/api/archive/video?id=' + encodeURIComponent(clip.id) + '&scope=' + encodeURIComponent(getArchiveScope());
  }

  function startPlaying(slot) {
    const clip = slot.clip;
    slot.video.playbackRate = Number(speed.value);
    slot.video.play().catch(error => {
      if (error.name === 'AbortError' || slot !== active || slot.clip !== clip || pending) return;
      running = false;
      showPlayButton();
      status('Не удалось начать воспроизведение. Нажмите «Пуск».');
    });
  }

  function prefetchNext() {
    const clip = followingClip(active.clip);
    const standby = slots.find(slot => slot !== active);
    if (clip && standby.clip !== clip) changeSource(standby, clip);
  }

  function ready(slot) {
    if (pending?.slot !== slot || slot.video.readyState < 1) return;
    if (!pending.positioned) {
      pending.positioned = true;
      const offset = (pending.time - slot.clip.start) / 1000;
      const position = clamp(offset, 0, Math.max(0, slot.video.duration - 0.04));
      if (Math.abs(slot.video.currentTime - position) > 0.035) slot.video.currentTime = position;
    }
    if (slot.video.seeking || slot.video.readyState < 2) return;
    if (active && active !== slot) active.video.classList.remove('playback-visible');
    slot.video.classList.add('playback-visible');
    active = slot;
    regionTools.showMedia(slot.video);
    pending = undefined;
    status();
    if (running) startPlaying(active);
    prefetchNext();
  }

  function showClip(clip, timestamp, play) {
    const target = slots.find(slot => slot.clip?.id === clip.id)
      ?? slots.find(slot => slot !== active);
    active?.video.pause();
    running = play;
    pending = { slot: target, time: Math.max(clip.start, timestamp), positioned: false };
    if (target.clip?.id !== clip.id || target.video.error) changeSource(target, clip);
    else target.clip = clip;
    showTime(secondsAt(pending.time));
    if (!active) status('Загружаем запись…');
    ready(target);
    showPlayButton();
  }

  function seek(seconds, autoplay) {
    refreshVersion++;
    refreshing = false;
    retriedClip = undefined;
    const clip = nextClip(seconds);
    if (clip && clip.start < timeAt(seconds + 1)) {
      showClip(clip, timeAt(seconds), autoplay);
      return;
    }
    active?.video.pause();
    pending = undefined;
    running = false;
    showTime(seconds);
    showPlayButton();
    status(clip ? 'Нет записи в это время. Следующая — ' + clock(secondsAt(clip.start)) + '.'
      : 'После выбранного времени записей за этот день нет.');
  }

  async function refreshPlayback(seconds, failedId) {
    const version = ++refreshVersion;
    refreshing = true;
    pending = undefined;
    active?.video.pause();
    status('Уточняем доступные записи…');
    showPlayButton();
    try {
      const result = await api('/api/archive/day?date=' + encodeURIComponent(selectedDate));
      if (version !== refreshVersion) return;
      day = result;
      spans = recordingSpans(day.segments);
      drawTimeline();
      renderSelection();
      const next = nextClip(seconds);
      if (!next) {
        seek(seconds, false);
        return;
      }
      if (failedId === next.id) {
        if (retriedClip === next.id) {
          running = false;
          showPlayButton();
          status('Запись на шкале есть, но открыть её не удалось.');
          return;
        }
        retriedClip = next.id;
      }
      showClip(next, timeAt(seconds), running);
    } catch (error) {
      if (version !== refreshVersion) return;
      running = false;
      showPlayButton();
      status(error.message);
    } finally {
      if (version === refreshVersion) refreshing = false;
    }
  }

  for (const slot of slots) {
    for (const event of ['loadeddata', 'canplay', 'seeked']) {
      slot.video.addEventListener(event, () => ready(slot));
    }
    slot.video.addEventListener('resize', () => {
      if (slot === active) regionTools.showMedia(slot.video);
    });
    slot.video.addEventListener('timeupdate', () => {
      if (slot !== active || pending || dragging || !running || !slot.clip) return;
      const position = slot.clip.start + slot.video.currentTime * 1000;
      showTime(secondsAt(position));
      if (position >= dayEnd()) {
        slot.video.pause();
        running = false;
        showPlayButton();
      }
    });
    slot.video.addEventListener('ended', () => {
      if (slot !== active || pending || !running) return;
      const clip = slot.clip;
      const completed = Math.min(clip.end, dayEnd());
      const next = followingClip(clip);
      if (next && completed < dayEnd()) showClip(next, completed, true);
      else {
        running = false;
        showTime(Math.ceil(secondsAt(completed)));
        showPlayButton();
      }
    });
    slot.video.addEventListener('error', () => {
      if (!slot.clip || (pending ? pending.slot !== slot : slot !== active)) return;
      if (refreshing || (!pending && !running)) return;
      const seconds = pending ? secondsAt(pending.time) : cursor;
      refreshPlayback(seconds, slot.clip.id);
    });
  }

  playButton.addEventListener('click', () => {
    if (running) {
      running = false;
      active?.video.pause();
    } else if (refreshing) {
      running = true;
    } else {
      follow = true;
      retriedClip = undefined;
      const clip = nextClip(cursor);
      if (clip && clip.start >= timeAt(cursor + 1)) {
        running = true;
        refreshPlayback(cursor);
      } else if (clip) {
        const position = !pending && active?.clip?.id === clip.id && Math.abs(
          secondsAt(clip.start + active.video.currentTime * 1000) - cursor,
        ) < 1.1 ? clip.start + active.video.currentTime * 1000 : timeAt(cursor);
        showClip(clip, position, true);
      }
    }
    showPlayButton();
  });

  speed.addEventListener('change', () => {
    for (const { video } of slots) video.playbackRate = video.defaultPlaybackRate = Number(speed.value);
  });
  timeline.addEventListener('input', () => {
    dragging = true;
    showTime(timeline.valueAsNumber);
  });
  timeline.addEventListener('change', () => {
    dragging = false;
    follow = true;
    seek(timeline.valueAsNumber, running);
  });
  scale.addEventListener('change', () => {
    follow = true;
    left = clamp(Math.floor(cursor - width() / 2), 0, daySeconds - width());
    drawTimeline();
  });
  for (const [button, direction] of [[previousWindow, -1], [nextWindow, 1]]) {
    button.addEventListener('click', () => {
      follow = false;
      left = clamp(left + direction * width() * 3 / 4, 0, daySeconds - width());
      drawTimeline();
    });
  }

  function markPoint() {
    return running && active && !pending && !dragging
      ? clamp(Math.round(secondsAt(active.clip.start + active.video.currentTime * 1000)), 0, daySeconds)
      : cursor;
  }

  function clearExport() {
    exportId = undefined;
    exportError = '';
  }

  for (const [button, set] of [
    [startButton, point => { from = point; }],
    [endButton, point => { to = point; }],
    [clearButton, () => { from = to = undefined; }],
  ]) {
    button.addEventListener('click', () => {
      set(markPoint());
      clearExport();
      renderSelection();
    });
  }

  exportButton.addEventListener('click', async () => {
    if (!(to > from) || exporting) return;
    const request = dayRequest;
    const bounds = [from, to];
    const region = regionTools.area();
    clearExport();
    exporting = true;
    renderSelection();
    try {
      const id = await exportRange(timeAt(from), timeAt(to), region);
      if (request === dayRequest && from === bounds[0] && to === bounds[1] && region === regionTools.area()) exportId = id;
    } catch (error) {
      if (request === dayRequest) exportError = error.message;
    } finally {
      exporting = false;
      renderSelection();
    }
  });

  async function selectDate(date) {
    selectedDate = date;
    byId('archive-date-label').textContent = dateLabel(date);
    const request = ++dayRequest;
    stopMedia();
    day = undefined;
    spans = [];
    from = to = undefined;
    clearExport();
    left = cursor = 0;
    follow = true;
    drawTimeline();
    showPlayButton();
    renderSelection();
    status('Загружаем записи за день…');
    try {
      const result = await api('/api/archive/day?date=' + encodeURIComponent(date));
      if (request !== dayRequest) return;
      day = result;
      if (!day.segments.length) {
        status('За выбранный день нет записей.');
        return;
      }
      spans = recordingSpans(day.segments);
      const first = day.segments[0];
      cursor = Math.max(0, Math.floor(secondsAt(first.start)));
      left = clamp(Math.floor(cursor - width() / 2), 0, daySeconds - width());
      drawTimeline();
      renderSelection();
      showClip(first, day.start, false);
    } catch (error) {
      if (request === dayRequest) status(error.message);
    }
  }

  function closeCalendar(restoreFocus = false) {
    calendarPanel.hidden = true;
    calendarToggle.setAttribute('aria-expanded', 'false');
    monthRequest++;
    if (restoreFocus) calendarToggle.focus();
  }

  async function renderCalendar() {
    const request = ++monthRequest;
    const first = new Date(calendarMonth + '-01T00:00:00Z');
    const today = dayFormat.format(Date.now());
    byId('calendar-month').textContent = monthFormat.format(first);
    calendarNext.disabled = calendarMonth >= today.slice(0, 7);
    const feedback = byId('calendar-feedback');
    feedback.textContent = 'Проверяем записи…';
    feedback.hidden = false;
    const offset = (first.getUTCDay() + 6) % 7;
    const following = new Date(first);
    following.setUTCMonth(following.getUTCMonth() + 1);
    const length = Math.round((following - first) / dayMs);
    const cells = Array.from({ length: offset }, () => document.createElement('span'));
    const buttons = new Map();
    for (let number = 1; number <= length; number++) {
      const date = calendarMonth + '-' + String(number).padStart(2, '0');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = number;
      button.dataset.date = date;
      button.setAttribute('aria-label', dateLabel(date));
      button.setAttribute('aria-pressed', String(date === selectedDate));
      button.disabled = date > today;
      cells.push(button);
      buttons.set(date, button);
    }
    calendarDays.replaceChildren(...cells);
    try {
      const { days } = await api('/api/archive/month?month=' + encodeURIComponent(calendarMonth));
      if (request !== monthRequest) return;
      for (const date of days) {
        const button = buttons.get(date);
        if (!button) continue;
        button.classList.add('has-recording');
        button.setAttribute('aria-label', dateLabel(date) + ', есть запись');
      }
      feedback.hidden = true;
    } catch (error) {
      if (request === monthRequest) feedback.textContent = error.message;
    }
  }

  calendarToggle.addEventListener('click', () => {
    if (!calendarPanel.hidden) return closeCalendar();
    calendarMonth = selectedDate.slice(0, 7);
    calendarToggle.setAttribute('aria-expanded', 'true');
    calendarPanel.hidden = false;
    renderCalendar();
  });

  for (const [button, direction] of [[byId('calendar-prev'), -1], [calendarNext, 1]]) {
    button.addEventListener('click', () => {
      const month = new Date(calendarMonth + '-01T00:00:00Z');
      month.setUTCMonth(month.getUTCMonth() + direction);
      calendarMonth = month.toISOString().slice(0, 7);
      renderCalendar();
    });
  }

  calendarDays.addEventListener('click', event => {
    const button = event.target.closest('button[data-date]');
    if (!button) return;
    closeCalendar(true);
    selectDate(button.dataset.date);
  });
  document.addEventListener('click', event => {
    if (!calendarPanel.hidden && !calendar.contains(event.target)) closeCalendar();
  });
  calendar.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !calendarPanel.hidden) {
      event.stopPropagation();
      closeCalendar(true);
    }
  });

  return {
    open(latestRecording) {
      if (opened) return;
      opened = true;
      selectDate(selectedDate ?? dayFormat.format(latestRecording ?? Date.now()));
    },
    close(resetDate = false) {
      opened = false;
      dayRequest++;
      stopMedia();
      closeCalendar();
      if (resetDate) selectedDate = undefined;
    },
    renderExport: renderSelection,
  };
}
