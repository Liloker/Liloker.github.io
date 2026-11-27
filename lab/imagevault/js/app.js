// 读取图片 (ImageVault reader, V1 + V2) — UI controller. All work happens in this page; nothing leaves the device.
import { MAX_PNG_FILE_BYTES, MIB } from './core/constants.js';
import { describe, finishDecode, openPng, STAGE_LABELS } from './core/decoder.js';
import { ERROR_MESSAGES, ImageVaultError } from './core/errors.js';
import { hasNativeInflate } from './core/inflate.js';

const HELP = {
  E_READ: '请确认口令正确，并且选的是原始 PNG（隔空投送或“文件”传送，未经微信、相册或截图）。',
  E_PNG_FORMAT: '只支持 Mac 端生成的 PNG 原文件。经过微信、相册或截图的图片已被重新压缩，请让对方用隔空投送或“文件”发送原文件。',
  E_NOT_STEGO: '请确认选的是 Mac 端生成的那张 PNG。',
  E_HEADER: '图片可能在传输中被改动，或由更新版本的编码器生成。',
  E_AUTH: '检查大小写和输入法后再试一次。如果确定口令无误，说明图片文件在传输中被修改过。',
  E_HASH: '数据与编码时记录的 SHA-256 不一致，已全部丢弃，没有生成任何文件。',
  E_MEMORY: '图片超过 3000 万像素或 150 MiB 的上限。请在 Mac 上换一张较小的载体重新编码。',
  E_CANCELLED: '没有生成任何文件，可以重新选择图片。',
  E_PASSWORD_REQUIRED: '请先输入保护口令。',
  E_BROWSER: '请用 iOS 16.4 或更新版本的 Safari，并通过 HTTPS 地址打开本页。',
};

const $ = (id) => document.getElementById(id);
const el = {
  net: $('net-status'),
  env: $('env-warning'),
  byte: $('byte'),
  steps: { pick: $('step-pick'), unlock: $('step-unlock'), save: $('step-save') },
  bodies: { pick: $('body-pick'), unlock: $('body-unlock'), save: $('body-save') },
  fileInput: $('file-input'),
  fileLabel: $('file-label'),
  facts: $('png-facts'),
  password: $('password'),
  togglePw: $('toggle-pw'),
  plainNote: $('plain-note'),
  decryptBtn: $('decrypt-btn'),
  resultName: $('result-name'),
  resultMeta: $('result-meta'),
  shareBtn: $('share-btn'),
  downloadBtn: $('download-btn'),
  timing: $('timing'),
  nextBtn: $('next-btn'),
  progress: $('progress'),
  progressLabel: $('progress-label'),
  progressFill: $('progress-fill'),
  cancelBtn: $('cancel-btn'),
  error: $('error'),
  errorTitle: $('error-title'),
  errorHelp: $('error-help'),
  errorCode: $('error-code'),
  install: $('install-help'),
};

/** Everything sensitive lives here and is dropped by clearAll(). */
let session = {
  opened: null, // decoder.openPng() result — V1 ciphertext or V2 low bits; never plaintext
  result: null, // { filename, zipBytes }
  url: null, // object URL of the ZIP blob
  abort: null,
  timings: [],
  stage: null,
  stageStart: 0,
  pngName: '',
};

// ------------------------------------------------------------------ formatting
function formatBytes(n) {
  const exact = `${n.toLocaleString('zh-CN')} 字节`;
  if (n >= MIB) return `${exact}（${(n / MIB).toFixed(2)} MiB）`;
  if (n >= 1024) return `${exact}（${(n / 1024).toFixed(1)} KiB）`;
  return exact;
}

function formatSeconds(ms) {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

// ------------------------------------------------------------------ step & progress UI
function setStep(name, state) {
  const step = el.steps[name];
  step.dataset.state = state;
  el.bodies[name].hidden = state === 'pending';
  if (state === 'active') step.setAttribute('aria-current', 'step');
  else step.removeAttribute('aria-current');
}

function showProgress(container, label) {
  container.appendChild(el.progress);
  el.progress.hidden = false;
  el.progressLabel.textContent = label;
  el.progress.dataset.indeterminate = '';
  el.progressFill.style.width = '0%';
  if (el.byte) el.byte.dataset.busy = '';
}

function hideProgress() {
  el.progress.hidden = true;
  if (el.byte) delete el.byte.dataset.busy;
}

function onStage(stage) {
  const now = performance.now();
  if (session.stage) session.timings.push([session.stage, now - session.stageStart]);
  session.stage = stage;
  session.stageStart = now;
  el.progressLabel.textContent = `${STAGE_LABELS[stage] || stage}…`;
  if (stage === 'extract') delete el.progress.dataset.indeterminate;
  else el.progress.dataset.indeterminate = '';
}

let rafPending = false;
let lastFraction = 0;
function onProgress(fraction) {
  lastFraction = fraction;
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    el.progressFill.style.width = `${Math.min(100, Math.round(lastFraction * 100))}%`;
  });
}

function closeStage() {
  if (session.stage) session.timings.push([session.stage, performance.now() - session.stageStart]);
  session.stage = null;
}

function showError(err, container) {
  const code = err instanceof ImageVaultError ? err.code : 'E_PNG_FORMAT';
  if (!(err instanceof ImageVaultError)) console.error(err); // eslint-disable-line no-console
  container.appendChild(el.error);
  el.errorTitle.textContent = ERROR_MESSAGES[code];
  el.errorHelp.textContent = HELP[code] || '';
  el.errorHelp.hidden = !HELP[code];
  el.errorCode.textContent = `错误码 ${code}`;
  el.error.hidden = false;
  return code;
}

function hideError() {
  el.error.hidden = true;
  el.password.removeAttribute('aria-invalid');
}

// ------------------------------------------------------------------ session lifecycle
function clearAll() {
  if (session.abort) session.abort.abort();
  if (session.url) URL.revokeObjectURL(session.url);
  if (session.result && session.result.zipBytes) session.result.zipBytes.fill(0); // best effort (§5.3)
  session = { opened: null, result: null, url: null, abort: null, timings: [], stage: null, stageStart: 0, pngName: '' };
  el.password.value = '';
  el.password.type = 'password';
  el.password.disabled = false;
  el.decryptBtn.disabled = false;
  $('pw-field').hidden = false;
  el.togglePw.textContent = '显示';
  el.togglePw.setAttribute('aria-pressed', 'false');
  el.fileInput.value = '';
  el.facts.hidden = true;
  el.facts.replaceChildren();
  el.plainNote.hidden = true;
  el.timing.textContent = '';
  hideProgress();
  hideError();
  setStep('pick', 'active');
  setStep('unlock', 'pending');
  setStep('save', 'pending');
  el.fileLabel.classList.remove('is-disabled');
  el.fileInput.disabled = false;
}

function fact(label, value) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  el.facts.append(dt, dd);
}

async function handleFile(file) {
  clearAll();
  if (!file) return;
  session.pngName = file.name;
  if (file.size > MAX_PNG_FILE_BYTES) {
    showError(new ImageVaultError('E_MEMORY'), el.bodies.pick);
    return;
  }
  const abort = new AbortController();
  session.abort = abort;
  el.fileInput.disabled = true;
  el.fileLabel.classList.add('is-disabled');
  showProgress(el.bodies.pick, '读取文件…');
  session.stage = 'file';
  session.stageStart = performance.now();
  try {
    let bytes = new Uint8Array(await file.arrayBuffer());
    if (abort.signal.aborted) throw new ImageVaultError('E_CANCELLED');
    const opened = await openPng(bytes, { onStage, onProgress, signal: abort.signal });
    bytes = null; // the raw PNG is no longer needed; only the extracted payload is kept
    closeStage();
    session.opened = opened;
    session.openTimings = session.timings.slice();
    session.abort = null;
    const info = describe(opened);
    hideProgress();
    fact('文件', file.name);
    fact('图片', `${info.width} × ${info.height}`);
    el.facts.hidden = false;
    setStep('pick', 'done');
    setStep('unlock', 'active');
    const needs = opened.needsPassword;
    el.plainNote.hidden = needs;
    $('pw-field').hidden = !needs;
    el.decryptBtn.textContent = '还原文件';
    if (needs) el.password.focus();
  } catch (err) {
    hideProgress();
    session.abort = null;
    session.opened = null;
    el.fileInput.disabled = false;
    el.fileInput.value = '';
    el.fileLabel.classList.remove('is-disabled');
    showError(err, el.bodies.pick);
  }
}

async function unlock() {
  if (!session.opened) return;
  hideError();
  const encrypted = session.opened.needsPassword;
  const password = encrypted ? el.password.value : null;
  if (encrypted && !password) {
    showError(new ImageVaultError('E_PASSWORD_REQUIRED'), el.bodies.unlock);
    el.password.setAttribute('aria-invalid', 'true');
    el.password.focus();
    return;
  }
  const abort = new AbortController();
  session.abort = abort;
  session.timings = (session.openTimings || []).slice(); // drop timings of earlier failed attempts
  el.decryptBtn.disabled = true;
  el.password.disabled = true;
  showProgress(el.bodies.unlock, '准备…');
  try {
    const result = await finishDecode(session.opened, password, { onStage, signal: abort.signal });
    closeStage();
    session.abort = null;
    session.result = { filename: result.filename, zipBytes: result.zipBytes };
    session.opened = null; // ciphertext no longer needed
    el.password.value = '';
    hideProgress();
    showResult();
  } catch (err) {
    hideProgress();
    session.abort = null;
    const code = showError(err, el.bodies.unlock);
    if (code === 'E_AUTH' || code === 'E_READ' || code === 'E_PASSWORD_REQUIRED') {
      el.password.setAttribute('aria-invalid', 'true');
      el.password.disabled = false;
      el.password.select();
      el.password.focus();
    } else if (code === 'E_CANCELLED') {
      el.password.disabled = false;
    } else {
      session.opened = null; // integrity failures are final for this image
      setStep('unlock', 'pending');
      setStep('pick', 'active');
      el.fileInput.disabled = false;
      el.fileInput.value = '';
      el.fileLabel.classList.remove('is-disabled');
      el.bodies.pick.appendChild(el.error);
    }
  } finally {
    el.decryptBtn.disabled = false;
    if (!session.result && session.opened) el.password.disabled = false;
  }
}

function canShareFiles(file) {
  try {
    return typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

function zipFile() {
  const { filename, zipBytes } = session.result;
  return new File([zipBytes], filename, { type: 'application/zip' });
}

function showResult() {
  const { filename, zipBytes } = session.result;
  setStep('unlock', 'done');
  setStep('save', 'active');
  el.resultName.textContent = filename;
  el.resultMeta.textContent = formatBytes(zipBytes.length);
  const total = session.timings.reduce((s, [, ms]) => s + ms, 0);
  const parts = session.timings
    .filter(([stage]) => STAGE_LABELS[stage])
    .map(([stage, ms]) => `${STAGE_LABELS[stage]} ${formatSeconds(ms)}`);
  el.timing.textContent = `本机耗时 ${formatSeconds(total)}：${parts.join('，')}`;
  const shareable = canShareFiles(zipFile());
  el.shareBtn.hidden = !shareable;
  el.downloadBtn.classList.toggle('btn--primary', !shareable);
  (shareable ? el.shareBtn : el.downloadBtn).focus();
}

async function shareZip() {
  if (!session.result) return;
  try {
    await navigator.share({ files: [zipFile()] });
  } catch (err) {
    if (err && err.name === 'AbortError') return; // user closed the share sheet
    downloadZip();
  }
}

function downloadZip() {
  if (!session.result) return;
  if (!session.url) {
    session.url = URL.createObjectURL(new Blob([session.result.zipBytes], { type: 'application/zip' }));
  }
  const a = document.createElement('a');
  a.href = session.url;
  a.download = session.result.filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ------------------------------------------------------------------ offline support
function setNet(state, text) {
  el.net.dataset.state = state;
  el.net.textContent = text;
}

async function setupOffline() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone) el.install.hidden = true;
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    setNet('error', '未启用离线缓存');
    return;
  }
  try {
    await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
    await navigator.serviceWorker.ready;
    setNet('ready', '离线可用');
  } catch {
    setNet('error', '离线缓存未启用');
  }
}

function checkEnvironment() {
  const missing = [];
  if (!hasNativeInflate()) missing.push('DecompressionStream');
  if (!(globalThis.crypto && crypto.subtle)) missing.push('Web Crypto');
  if (missing.length) {
    el.env.textContent = `${ERROR_MESSAGES.E_BROWSER}（缺少 ${missing.join('、')}）`;
    el.env.hidden = false;
    el.fileInput.disabled = true;
    el.fileLabel.classList.add('is-disabled');
    return false;
  }
  return true;
}

// ------------------------------------------------------------------ wiring
el.fileInput.addEventListener('change', () => handleFile(el.fileInput.files && el.fileInput.files[0]));
el.decryptBtn.addEventListener('click', unlock);
el.password.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') unlock();
});
el.password.addEventListener('input', hideError);
el.togglePw.addEventListener('click', () => {
  const show = el.password.type === 'password';
  el.password.type = show ? 'text' : 'password';
  el.togglePw.textContent = show ? '不显示' : '显示';
  el.togglePw.setAttribute('aria-pressed', String(show));
});
el.cancelBtn.addEventListener('click', () => session.abort && session.abort.abort());
el.shareBtn.addEventListener('click', shareZip);
el.downloadBtn.addEventListener('click', downloadZip);
el.nextBtn.addEventListener('click', () => {
  clearAll();
  el.fileLabel.focus();
});
window.addEventListener('pagehide', clearAll);

clearAll();
checkEnvironment();
setupOffline();
