export function createScheduleForm({ api, formatClock, dateInputFormat, displayDate, formatSize, update }) {
  const byId = id => document.getElementById(id);
  const dialog = byId('schedule-dialog');
  const opener = byId('schedule-open');
  const form = byId('schedule-form');
  const submit = byId('schedule-submit');
  const measure = byId('schedule-measure');
  const buttons = [...byId('schedule-hours').querySelectorAll('button')];
  const name = byId('schedule-folder-name');
  const cancel = byId('schedule-cancel');
  const newPlan = byId('schedule-new');
  const result = byId('schedule-result');
  const startFields = byId('schedule-start-fields');
  const startDate = byId('schedule-start-date');
  const startTime = byId('schedule-start-time');
  const endDate = byId('schedule-end-date');
  const endTime = byId('schedule-end-time');
  const phases = {
    scheduled: 'Запланировано',
    recording: 'Идёт запись по расписанию',
    done: 'Запись завершена',
    cancelled: 'Расписание остановлено',
    failed: 'Запись не завершена',
  };
  let hours = 1;
  let estimate;
  let estimateVersion = 0;
  let estimateTimer;
  let waiting = false;
  let measuring = false;
  let saving = false;
  let state;
  let offline = false;
  let key;
  let dismissedResult;

  const startNow = () => form.elements['schedule-start-mode'].value === 'now';
  const dateValue = (date, time) => {
    const clock = formatClock(time.value);
    return date.value && clock ? Date.parse(date.value + 'T' + clock + '+03:00') : NaN;
  };
  const fullResultKey = plan => plan && plan.start + '/' + plan.end + '/' + plan.phase;
  const setText = (id, value) => {
    const element = byId(id);
    if (element.textContent !== value) element.textContent = value;
  };

  function showMessage(message = '', error = true) {
    setText('schedule-feedback', message);
    const feedback = byId('schedule-feedback');
    feedback.hidden = !message;
    feedback.dataset.error = String(error);
  }

  function setDate(date, time, stamp) {
    const [day, clock] = dateInputFormat.format(stamp).split(' ');
    date.value = day;
    time.value = clock.slice(0, 5) + (clock.endsWith(':00') ? '' : clock.slice(5));
  }

  function fillQuickEnd() {
    const start = startNow() ? Date.now() : dateValue(startDate, startTime);
    if (hours && Number.isFinite(start)) setDate(endDate, endTime, start + hours * 3_600_000);
    for (const button of buttons) button.setAttribute('aria-pressed', String(Number(button.dataset.hours) === hours));
  }

  function resetDraft() {
    form.reset();
    hours = 1;
    const now = Date.now();
    const [today] = dateInputFormat.format(now).split(' ');
    startDate.min = endDate.min = today;
    setDate(startDate, startTime, Math.ceil((now + 5 * 60_000) / 60_000) * 60_000);
    fillQuickEnd();
    syncFields();
  }

  function syncFields() {
    startFields.hidden = startNow();
    submit.textContent = saving ? 'Сохраняем…' : (startNow() ? 'Начать запись' : 'Запланировать');
    byId('schedule-takeover').hidden = !state?.wanted;
  }

  function draft() {
    const start = startNow() ? null : dateValue(startDate, startTime);
    const end = dateValue(endDate, endTime);
    if ((start !== null && !Number.isFinite(start)) || !Number.isFinite(end)) {
      throw new Error('Укажите дату и время в формате ЧЧ:ММ.');
    }
    return { start, end, hours: start === null ? hours : null, folderName: name.value.trim() };
  }

  function renderEstimate() {
    setText('schedule-total', estimate?.rate ? '≈ ' + formatSize(estimate.total) : (waiting ? 'Считаем…' : '—'));
    setText('schedule-required', estimate?.rate ? formatSize(estimate.required) : '—');
    setText('schedule-free', estimate ? formatSize(estimate.freeBytes) : '—');
    byId('schedule-resolved').hidden = !estimate?.destination;
    if (estimate?.destination) setText('schedule-resolved', estimate.destination);
    name.placeholder = estimate?.folderName ?? 'Автоматически по времени начала';
    byId('schedule-free').classList.toggle('insufficient', Boolean(estimate?.blockers.includes('disk')));
    const file = byId('schedule-file-size');
    file.hidden = !estimate?.rate;
    if (!file.hidden) setText('schedule-file-size', '≈ ' + formatSize(estimate.rate) + '/ч · до ≈ ' + formatSize(estimate.file) + ' на файл');
    measure.hidden = !estimate || Boolean(estimate.rate);
    measure.disabled = offline || measuring || saving;
    measure.textContent = measuring ? 'Измеряем…' : 'Измерить расход';
    submit.disabled = offline || saving || waiting || measuring || !estimate?.rate || estimate.blockers.length > 0;
  }

  function updateEstimate() {
    const version = ++estimateVersion;
    clearTimeout(estimateTimer);
    estimate = undefined;
    waiting = false;
    syncFields();
    renderEstimate();
    if (offline) {
      showMessage('Видеорегистратор недоступен.');
      return;
    }
    let body;
    try { body = draft(); }
    catch (error) {
      showMessage(error.message);
      return;
    }
    waiting = true;
    renderEstimate();
    showMessage('Проверяем свободное место на диске…', false);
    estimateTimer = setTimeout(async () => {
      try {
        const quote = await api('/api/schedule/estimate', body);
        if (version !== estimateVersion) return;
        estimate = quote;
        if (!quote.rate) showMessage('Для расчёта нажмите «Измерить расход».');
        else if (quote.blockers.includes('disk')) {
          showMessage('С запасом нужно ' + formatSize(quote.required) + ', а на диске свободно '
            + formatSize(quote.freeBytes) + '. Сократите длительность.');
        } else showMessage();
      } catch (error) {
        if (version === estimateVersion) showMessage(error.message);
      } finally {
        if (version === estimateVersion) {
          waiting = false;
          renderEstimate();
        }
      }
    }, 140);
  }

  function drawPlan(plan) {
    const active = plan?.phase === 'scheduled' || plan?.phase === 'recording';
    const show = Boolean(plan && fullResultKey(plan) !== dismissedResult);
    result.hidden = !show;
    form.hidden = show;
    opener.dataset.active = String(active);
    if (!show) return;
    const bytes = plan.bytes ?? 0;
    setText('schedule-phase', phases[plan.phase]);
    setText('schedule-result-size', bytes || !active ? formatSize(bytes) : '≈ ' + formatSize(plan.total));
    setText('schedule-result-start', displayDate(plan.start));
    setText('schedule-result-end', displayDate(plan.end));
    setText('schedule-result-folder', plan.destination);
    setText('schedule-result-message', plan.needsPassword
      ? 'Введите пароль камеры в настройках подключения, чтобы запись могла начаться.'
      : plan.message ?? (plan.phase === 'scheduled' ? 'Запись запустится автоматически, пока регистратор работает.' : ''));
    cancel.hidden = !active;
    cancel.disabled = offline || saving;
    cancel.textContent = plan.phase === 'recording' ? 'Остановить запись' : 'Отменить расписание';
    newPlan.hidden = active;
  }

  opener.addEventListener('click', () => {
    drawPlan(state.schedule);
    if (!startDate.value) resetDraft();
    if (!form.hidden) {
      fillQuickEnd();
      updateEstimate();
    }
    dialog.showModal();
  });
  byId('schedule-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => opener.focus());
  byId('schedule-hours').addEventListener('click', event => {
    const button = event.target.closest('button[data-hours]');
    if (!button) return;
    hours = Number(button.dataset.hours);
    fillQuickEnd();
    updateEstimate();
  });
  form.addEventListener('input', event => {
    if (event.target === endDate || event.target === endTime) hours = null;
    if (event.target !== endDate && event.target !== endTime && event.target !== name) fillQuickEnd();
    else for (const button of buttons) button.setAttribute('aria-pressed', String(Number(button.dataset.hours) === hours));
    updateEstimate();
  });
  measure.addEventListener('click', async () => {
    measuring = true;
    renderEstimate();
    showMessage('Измеряем расход по короткой пробе с камеры…', false);
    try {
      await api('/api/schedule/measure', {});
      updateEstimate();
    } catch (error) {
      showMessage(error.message);
    } finally {
      measuring = false;
      renderEstimate();
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    saving = true;
    syncFields();
    renderEstimate();
    try { update(await api('/api/schedule', { ...draft(), folderName: estimate.folderName })); }
    catch (error) { showMessage(error.message); }
    finally {
      saving = false;
      syncFields();
      renderEstimate();
    }
  });
  cancel.addEventListener('click', async () => {
    saving = true;
    drawPlan(state.schedule);
    try { update(await api('/api/schedule/cancel', {})); }
    catch (error) { setText('schedule-result-message', error.message); }
    finally {
      saving = false;
      cancel.disabled = offline;
    }
  });
  newPlan.addEventListener('click', () => {
    dismissedResult = fullResultKey(state.schedule);
    resetDraft();
    drawPlan(state.schedule);
    updateEstimate();
    form.querySelector('input:checked').focus();
  });

  return {
    render(next, disconnected) {
      state = next;
      offline = disconnected;
      opener.hidden = !state.scheduleAvailable;
      opener.disabled = disconnected;
      drawPlan(state.schedule);
      if (!dialog.open || form.hidden) return;
      byId('schedule-takeover').hidden = !state.wanted;
      const nextKey = [state.settings.folder, state.settings.maxBytes, state.settings.seconds, offline].join('\0');
      if (nextKey !== key) {
        key = nextKey;
        updateEstimate();
      }
    },
  };
}
