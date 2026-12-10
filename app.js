(() => {
  'use strict';

  const cfg = window.APP_CONFIG || {};
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const DB_NAME = 'voice-drive';
  const STORE = 'queue';
  const $ = (id) => document.getElementById(id);

  const state = {
    tokenClient: null,
    pickerReady: false,
    token: null,
    tokenExp: 0,
    tokenWaiter: null,      // 進行中のトークン取得 {resolve, reject}
    folder: loadFolder(),   // {id, name}
    recorder: null,
    stream: null,
    chunks: [],
    mime: '',
    startedAt: 0,
    timerId: null,
    wakeLock: null,
    pending: null,          // 録音直後・保存前のデータ
    flushing: false,
  };

  // ---------- 小さな補助 ----------
  function loadFolder() {
    try { return JSON.parse(localStorage.getItem('folder') || 'null'); } catch (e) { return null; }
  }
  function saveFolder(f) {
    try { localStorage.setItem('folder', JSON.stringify(f)); } catch (e) { /* 保存できなくても動作は続ける */ }
  }
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 3500);
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function fmt(ms) {
    const s = Math.floor(ms / 1000);
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
  }
  function stamp(iso) {
    const d = new Date(iso);
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }
  function extFor(mime) {
    if (mime.includes('mp4')) return 'm4a';
    if (mime.includes('ogg')) return 'ogg';
    return 'webm';
  }
  function pickMime() {
    const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  }

  // ---------- 起動 ----------
  window.addEventListener('load', init);

  function init() {
    if (!cfg.GOOGLE_CLIENT_ID || cfg.GOOGLE_CLIENT_ID.startsWith('YOUR_')) {
      toast('config.js にGoogleの設定を入れてください');
    }
    $('signInBtn').addEventListener('click', onSignInClick);
    $('pickFolderBtn').addEventListener('click', pickFolder);
    $('recBtn').addEventListener('click', toggleRecord);
    $('saveBtn').addEventListener('click', saveCurrent);
    $('discardBtn').addEventListener('click', () => {
      if (confirm('この録音を破棄しますか？')) discardCurrent();
    });
    $('retryBtn').addEventListener('click', flushQueue);
    window.addEventListener('online', flushQueue);

    renderFolder();
    refreshQueue();
    initGoogle();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
    flushQueue();
  }

  // ---------- Google 認証・フォルダ選択 ----------
  function initGoogle() {
    if (!window.google || !google.accounts || !google.accounts.oauth2) {
      toast('Googleの読み込みに失敗しました。通信を確認してください');
      return;
    }
    state.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: cfg.GOOGLE_CLIENT_ID,
      scope: SCOPE,
      callback: onTokenResponse,
      error_callback: (err) => {
        const w = state.tokenWaiter;
        state.tokenWaiter = null;
        if (w) w.reject(new Error((err && err.type) || 'auth'));
      },
    });
    if (window.gapi) {
      gapi.load('picker', () => { state.pickerReady = true; });
    }
  }

  function onTokenResponse(resp) {
    const w = state.tokenWaiter;
    state.tokenWaiter = null;
    if (resp.error) {
      if (w) w.reject(new Error(resp.error));
      return;
    }
    state.token = resp.access_token;
    // 期限の1分前に切れた扱いにして、余裕を持って取り直す
    state.tokenExp = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
    if (w) w.resolve(state.token);
  }

  // interactive=true: ポップアップを出す（ボタン操作の中から呼ぶこと）
  // interactive=false: 画面を出さずに取り直す（失敗することがある）
  function getToken(interactive) {
    if (state.token && Date.now() < state.tokenExp) return Promise.resolve(state.token);
    return new Promise((resolve, reject) => {
      if (!state.tokenClient) return reject(new Error('auth'));
      state.tokenWaiter = { resolve, reject };
      state.tokenClient.requestAccessToken({ prompt: interactive ? '' : 'none' });
    });
  }

  async function onSignInClick() {
    try {
      await getToken(true);
      $('signInBtn').textContent = 'サインイン中';
      toast('サインインしました');
      flushQueue();
    } catch (e) {
      toast('サインインできませんでした');
    }
  }

  async function pickFolder() {
    if (!state.pickerReady) return toast('まだ読み込み中です。少し待ってください');
    let token;
    try {
      token = await getToken(true);
    } catch (e) {
      return toast('先にGoogleにサインインしてください');
    }
    const view = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true)
      .setMimeTypes('application/vnd.google-apps.folder');
    const picker = new google.picker.PickerBuilder()
      .addView(view)
      .setOAuthToken(token)
      .setDeveloperKey(cfg.GOOGLE_API_KEY)
      .setAppId(cfg.GOOGLE_APP_ID)
      .setTitle('保存先フォルダを選ぶ')
      .setCallback((data) => {
        if (data.action === google.picker.Action.PICKED && data.docs && data.docs[0]) {
          state.folder = { id: data.docs[0].id, name: data.docs[0].name };
          saveFolder(state.folder);
          renderFolder();
          toast('保存先を設定しました');
        }
      })
      .build();
    picker.setVisible(true);
  }

  function renderFolder() {
    $('folderName').textContent = state.folder ? `保存先: ${state.folder.name}` : '未選択';
  }

  // ---------- 録音 ----------
  function toggleRecord() {
    if (state.recorder && state.recorder.state !== 'inactive') stopRecord();
    else startRecord();
  }

  async function startRecord() {
    if (state.pending) return toast('先に「保存する」か「破棄」をしてください');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      return toast('このブラウザは録音に対応していません');
    }
    try {
      state.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      return toast('マイクを使えません。許可を確認してください');
    }
    const mime = pickMime();
    state.recorder = new MediaRecorder(state.stream, mime ? { mimeType: mime } : undefined);
    state.mime = state.recorder.mimeType || mime || 'audio/webm';
    state.chunks = [];
    state.recorder.addEventListener('dataavailable', (e) => { if (e.data && e.data.size) state.chunks.push(e.data); });
    state.recorder.addEventListener('stop', onRecorded);
    state.recorder.start(1000);

    state.startedAt = Date.now();
    updateTimer();
    state.timerId = setInterval(updateTimer, 500);
    $('recBtn').classList.add('on');
    $('recState').textContent = '録音中… もう一度押すと停止します';
    $('previewCard').hidden = true;

    // 録音中は画面を消さないようにする（対応している端末のみ）
    try {
      if (navigator.wakeLock) state.wakeLock = await navigator.wakeLock.request('screen');
    } catch (e) { /* 非対応でも録音は続ける */ }
  }

  function stopRecord() {
    clearInterval(state.timerId);
    state.recorder.stop();
    state.stream.getTracks().forEach((t) => t.stop());
    try { if (state.wakeLock) state.wakeLock.release(); } catch (e) { /* ignore */ }
    state.wakeLock = null;
  }

  function onRecorded() {
    const durationMs = Date.now() - state.startedAt;
    const type = state.mime.split(';')[0];
    const blob = new Blob(state.chunks, { type });
    state.chunks = [];
    $('recBtn').classList.remove('on');
    $('recState').textContent = 'ボタンを押して録音を開始';
    $('timer').textContent = fmt(durationMs);

    if (!blob.size) return toast('録音データがありません');

    state.pending = {
      blob,
      ext: extFor(type),
      durationMs,
      createdAt: new Date().toISOString(),
    };
    $('preview').src = URL.createObjectURL(blob);
    $('previewCard').hidden = false;
  }

  function discardCurrent() {
    state.pending = null;
    const audio = $('preview');
    if (audio.src) URL.revokeObjectURL(audio.src);
    audio.removeAttribute('src');
    audio.load();
    $('previewCard').hidden = true;
    $('timer').textContent = '00:00:00';
  }

  function updateTimer() {
    $('timer').textContent = fmt(Date.now() - state.startedAt);
  }

  // ---------- 保存（端末の中のキューに入れて、送信を試す） ----------
  async function saveCurrent() {
    const p = state.pending;
    if (!p) return;
    if (!state.folder) return toast('先に保存先フォルダを選んでください');

    const kubun = document.querySelector('input[name="kubun"]:checked').value;
    const item = {
      id: (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random(),
      name: `${kubun}_${stamp(p.createdAt)}.${p.ext}`,
      kubun,
      folderId: state.folder.id,
      folderName: state.folder.name,
      mime: p.blob.type,
      blob: p.blob,
      durationMs: p.durationMs,
      createdAt: p.createdAt,
      lastError: '',
    };
    try {
      await dbPut(item);
    } catch (e) {
      return toast('端末に保存できませんでした。容量を確認してください');
    }
    discardCurrent();
    toast('保存しました。送信を試します');
    await refreshQueue();
    flushQueue();
  }

  // ---------- Drive への送信 ----------
  async function flushQueue() {
    if (state.flushing) return;
    state.flushing = true;
    try {
      const items = (await dbAll()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const item of items) {
        if (!navigator.onLine) break;
        try {
          const token = await getToken(false);
          await uploadToDrive(item, token);
          await dbDel(item.id);
          toast(`送信しました: ${item.name}`);
        } catch (e) {
          item.lastError = String(e.message || e);
          await dbPut(item);
          // 認証切れ・通信エラーなら、残りも同じ理由で失敗するので止める
          break;
        }
        await refreshQueue();
      }
    } catch (e) {
      console.error(e);
    } finally {
      state.flushing = false;
      await refreshQueue();
    }
  }

  async function uploadToDrive(item, token) {
    const meta = {
      name: item.name,
      parents: [item.folderId],
      mimeType: item.mime || 'application/octet-stream',
      description: `区分: ${item.kubun} / 録音日時: ${item.createdAt}`,
      appProperties: { kubun: item.kubun, durationMs: String(item.durationMs || '') },
    };
    const boundary = 'voicedrive' + Date.now().toString(36) + Math.random().toString(36).slice(2);
    // Drive の multipart アップロードは multipart/related の形式が必要
    const head =
      `--${boundary}\r\n` +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(meta) + '\r\n' +
      `--${boundary}\r\n` +
      `Content-Type: ${meta.mimeType}\r\n\r\n`;
    const body = new Blob([head, item.blob, `\r\n--${boundary}--`]);

    const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    });
    if (res.status === 401) {
      state.token = null;
      throw new Error('auth');
    }
    if (!res.ok) throw new Error('upload ' + res.status);
    return res.json();
  }

  // ---------- 送信待ちの表示 ----------
  async function refreshQueue() {
    const items = (await dbAll()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    $('queueCount').textContent = String(items.length);
    const ul = $('queueList');
    ul.textContent = '';
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = 'ありません';
      ul.appendChild(li);
      return;
    }
    for (const it of items) {
      const li = document.createElement('li');
      li.textContent = `${it.name}（保存先: ${it.folderName}）`;
      if (it.lastError) {
        const note = document.createElement('div');
        note.className = 'muted';
        note.textContent = '送信待ち — ' + (it.lastError === 'auth' ? 'サインインすると送信されます' : '通信できたときに再送します');
        li.appendChild(note);
      }
      ul.appendChild(li);
    }
  }

  // ---------- 端末内の保存（IndexedDB） ----------
  let dbPromise = null;
  function openDb() {
    // 接続は1回だけ開いて使い回す
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { dbPromise = null; reject(req.error); };
      });
    }
    return dbPromise;
  }
  async function dbAll() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function dbPut(item) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function dbDel(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
})();
