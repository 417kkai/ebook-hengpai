const API = '/api/format-convert';
const MAX_BYTES = 20 * 1024 * 1024;
const FORMATS = new Set(['epub', 'azw3', 'mobi', 'pdf', 'txt', 'docx']);
const HEALTH_DELAYS = [0, 1500, 3000, 4500, 7000, 9000, 11000, 12000, 12000];
const byId = (id) => document.getElementById(id);

const tabs = [byId('horizontal-tab'), byId('format-tab')];
const formatPanel = byId('format-panel');
const instructions = byId('instructions-link');
const form = byId('format-converter');
const dropzone = byId('format-dropzone');
const sourceTitle = byId('format-source-title');
const fileSize = byId('format-file-size');
const choose = byId('format-choose');
const input = byId('format-input');
const source = byId('format-source');
const target = byId('format-target');
const submit = byId('format-submit');
const serviceStatus = byId('format-service-status');
const retry = byId('format-retry');
const result = byId('format-result');
const status = byId('format-status');
const progress = byId('format-progress');
const download = byId('format-download');

let book = null;
let sourceFormat = '';
let service = 'idle';
let busy = false;
let downloadUrl = null;

function updateControls() {
  form.setAttribute('aria-busy', String(busy));
  choose.disabled = input.disabled = target.disabled = busy;
  submit.disabled = busy || !book || service !== 'ready';
}

function setService(state, message = '') {
  service = state;
  serviceStatus.textContent = message;
  serviceStatus.dataset.state = state;
  retry.hidden = state !== 'unavailable';
  updateControls();
}

async function checkService() {
  if (service === 'checking' || service === 'ready') return;
  setService('checking', '正在连接格式转换服务。服务启动可能需要一两分钟。');
  for (const delay of HEALTH_DELAYS) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const response = await fetch(API, {cache: 'no-store', signal: AbortSignal.timeout(4500)});
      if (response.ok && (await response.json()).available === true) {
        setService('ready');
        return;
      }
    } catch {
      // Transient network errors are retried within the same connection check.
    }
  }
  setService('unavailable', '暂时无法连接格式转换服务。');
}

function activateTab(active) {
  for (const tab of tabs) {
    const selected = tab === active;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).hidden = !selected;
  }
  const isFormat = active === tabs[1];
  instructions.href = isFormat ? '#format-instructions' : '#instructions';
  if (isFormat) void checkService();
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', (event) => {
    const destination = {
      ArrowLeft: tabs[(index + tabs.length - 1) % tabs.length],
      ArrowRight: tabs[(index + 1) % tabs.length],
      Home: tabs[0],
      End: tabs.at(-1),
    }[event.key];
    if (!destination) return;
    event.preventDefault();
    for (const candidate of tabs) candidate.tabIndex = candidate === destination ? 0 : -1;
    destination.focus();
  });
});

function notify(message, kind) {
  status.textContent = message;
  result.dataset.kind = kind;
}

function clearResult() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  download.hidden = true;
  download.removeAttribute('href');
  result.removeAttribute('data-kind');
  status.textContent = '';
}

function selectFiles(files) {
  if (busy || !files?.length) return;
  clearResult();
  book = null;
  sourceFormat = '';
  const file = files[0];
  const extension = file.name.match(/\.([^.]+)$/u)?.[1].toLowerCase();
  if (files.length > 1) {
    notify('每次只能转换一个文件。', 'error');
  } else if (!FORMATS.has(extension)) {
    notify('请选择 EPUB、AZW3、MOBI、PDF、TXT 或 DOCX 文件。', 'error');
  } else if (file.size > MAX_BYTES) {
    notify('文件超过 20 MiB，请选择较小的文件。', 'error');
  } else if (!file.size) {
    notify('文件为空，请重新选择。', 'error');
  } else {
    book = file;
    sourceFormat = extension;
  }

  sourceTitle.textContent = book?.name ?? '拖放电子书文件';
  sourceTitle.title = book?.name ?? '';
  source.textContent = sourceFormat.toUpperCase() || '未选择';
  fileSize.hidden = !book;
  if (book?.size >= 1024 * 1024) {
    fileSize.textContent = `${(book.size / (1024 * 1024)).toFixed(1)} MiB`;
  } else if (book?.size >= 1024) {
    fileSize.textContent = `${(book.size / 1024).toFixed(1)} KiB`;
  } else {
    fileSize.textContent = book ? `${book.size} B` : '';
  }
  choose.textContent = book ? '更换文件' : '选择文件';
  const previousTarget = target.value;
  for (const option of target.options) option.disabled = option.hidden = option.value === sourceFormat;
  if (previousTarget === sourceFormat || !FORMATS.has(previousTarget)) {
    target.value = sourceFormat === 'epub' ? 'azw3' : 'epub';
  }
  updateControls();
}

retry.addEventListener('click', checkService);
choose.addEventListener('click', () => input.click());
input.addEventListener('change', () => {
  selectFiles(input.files);
  input.value = '';
});
target.addEventListener('change', clearResult);
dropzone.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
  if (!busy) dropzone.dataset.over = '';
});
dropzone.addEventListener('dragleave', (event) => {
  if (!dropzone.contains(event.relatedTarget)) delete dropzone.dataset.over;
});
dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  delete dropzone.dataset.over;
  selectFiles(event.dataTransfer?.files);
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  const to = target.value;
  if (!FORMATS.has(to) || sourceFormat === to) return;
  clearResult();
  busy = true;
  updateControls();
  progress.hidden = false;
  notify('正在上传并转换文件…', 'busy');
  try {
    const response = await fetch(`${API}?${new URLSearchParams({from: sourceFormat, to})}`, {
      method: 'POST',
      headers: {'Content-Type': 'application/octet-stream'},
      body: book,
    });
    if (!response.ok) {
      const details = await response.json().catch(() => null);
      if (response.status === 503 && details?.retryable === true) {
        service = 'idle';
        void checkService();
        notify('连接恢复后，请再次点击「上传并转换」。', 'busy');
        return;
      }
      throw new Error(typeof details?.error === 'string' ? details.error : '格式转换失败，请稍后重试。');
    }
    const file = await response.blob();
    if (!file.size || /^(text\/html|application\/json)\b/u.test(file.type)) {
      throw new Error('服务器没有返回转换文件，请稍后重试。');
    }
    downloadUrl = URL.createObjectURL(file);
    download.href = downloadUrl;
    download.download = `${book.name.replace(/\.[^.]+$/u, '') || '电子书'}.${to}`;
    download.hidden = false;
    notify('转换完成', 'success');
    if (!formatPanel.hidden) download.focus();
  } catch (error) {
    const message = error instanceof TypeError
      ? '无法连接转换服务，请检查网络后重试。'
      : error.message || '格式转换失败，请稍后重试。';
    notify(message, 'error');
  } finally {
    progress.hidden = true;
    busy = false;
    updateControls();
  }
});
