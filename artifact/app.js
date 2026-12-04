// 整備記録帳（claude.ai アーティファクト版）
// 記録は db（閲覧者本人だけが読み書きできる data/users/<id>/ の下）に、
// 車体の写真と明細書の写真・PDF は assets に保存する。読み取りは sample（閲覧者の Claude）で行う。
(function () {
  'use strict';

  const A = window.Analysis;
  const $ = (sel, root) => (root || document).querySelector(sel);

  const VEHICLE_FIELDS = [
    ['name', '車名'],
    ['maker', 'メーカー'],
    ['model', '型式'],
    ['firstRegistration', '初度登録年月'],
    ['plate', '登録番号'],
    ['vin', '車台番号'],
    ['engine', '原動機の型式'],
    ['purchaseDate', '購入日'],
    ['purchaseOdometer', '購入時走行距離 (km)'],
    ['inspectionExpiry', '車検満了日'],
    ['memo', 'メモ'],
  ];
  const RECORD_FIELDS = ['date', 'odometer', 'content', 'parts', 'partsCost', 'laborCost', 'note'];
  const NUMBER_FIELDS = new Set(['odometer', 'partsCost', 'laborCost']);
  const PRESET_CONTENTS = [
    'エンジンオイル交換', 'オイルエレメント交換', 'タイヤ交換', 'タイヤローテーション', '車検', '12ヶ月点検',
    'バッテリー交換', 'ブレーキパッド交換', 'ブレーキフルード交換', 'ワイパーゴム交換', 'エアコンフィルター交換',
    'エアクリーナー交換', 'スパークプラグ交換', 'LLC（冷却水）交換', 'ATF/CVTF交換',
  ];
  const DEFAULT_VEHICLE_ID = 'v1';
  const PHOTO_MAX = 1280; // 車体写真の長辺
  const DOC_MAX = 2400; // 明細書写真の長辺（文字が読める大きさを残す）
  const ASSET_MAX_BYTES = 20 * 1024 * 1024;
  const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
  const PDFJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  const PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // ---------- 実行環境 ----------
  const rt = { db: null, assets: null, sample: null, downloads: null, imageCaps: null };
  let garageRef = null;
  let recordsCol = null;
  let ready = false;

  // ---------- 状態 ----------
  let garage = { vehicles: [{ id: DEFAULT_VEHICLE_ID, info: {} }], currentId: DEFAULT_VEHICLE_ID };
  let records = []; // 全車両分。{ id, vehicleId, date, ..., files: [{id, kind, name}] }
  let sort = { key: 'date', dir: 'desc' };
  let filter = '';
  let query = '';

  function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  const clone = (o) => JSON.parse(JSON.stringify(o));

  function current() {
    return garage.vehicles.find((v) => v.id === garage.currentId) || garage.vehicles[0];
  }
  function currentRecords() {
    const id = current().id;
    return records.filter((r) => r.vehicleId === id);
  }
  function vehicleLabel(v, i) {
    const name = [v.info.maker, v.info.name].filter(Boolean).join(' ');
    return name || '車両 ' + (i + 1);
  }
  function blobUrl(id) {
    return '/_blob/' + encodeURIComponent(id);
  }

  // ---------- 表示ユーティリティ ----------
  const yen = (n) => (n === null || n === undefined ? '' : Math.round(n).toLocaleString('ja-JP'));
  const km = (n) => (n === null || n === undefined ? '' : Math.round(n).toLocaleString('ja-JP'));

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.entries(attrs).forEach(([k, v]) => {
        if (v === undefined || v === null) return;
        if (k === 'text') node.textContent = v;
        else if (k === 'className') node.className = v;
        else node.setAttribute(k, v);
      });
    }
    (children || []).forEach((c) => node.append(c));
    return node;
  }

  function setStatus(sel, text, isError) {
    const node = $(sel);
    node.textContent = text || '';
    node.classList.toggle('error', !!isError);
  }

  function setBanner(text, isError) {
    const b = $('#banner');
    b.hidden = !text;
    b.textContent = text || '';
    b.classList.toggle('error', !!isError);
  }

  function fmtBytes(n) {
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function today() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // ---------- 確認ダイアログ（confirm() はアーティファクトでは使えない） ----------
  function confirmBox(message, okLabel, danger) {
    const dlg = $('#confirmDialog');
    $('#confirmText').textContent = message;
    const ok = $('#confirmOk');
    ok.textContent = okLabel || 'OK';
    ok.className = danger ? 'danger' : 'primary';
    return new Promise((resolve) => {
      const done = (v) => {
        ok.onclick = null;
        $('#confirmCancel').onclick = null;
        dlg.onclose = null;
        if (dlg.open) dlg.close();
        resolve(v);
      };
      ok.onclick = () => done(true);
      $('#confirmCancel').onclick = () => done(false);
      dlg.onclose = () => done(false);
      dlg.showModal();
      $('#confirmCancel').focus();
    });
  }

  document.querySelectorAll('dialog [data-close]').forEach((b) => {
    b.addEventListener('click', () => b.closest('dialog').close());
  });

  // ---------- 保存（1 文書ずつ順番に書く） ----------
  const chains = new Map();
  function serial(key, fn) {
    const prev = chains.get(key) || Promise.resolve();
    const p = prev.then(fn, fn);
    chains.set(key, p);
    const clean = () => { if (chains.get(key) === p) chains.delete(key); };
    p.then(clean, clean);
    return p;
  }

  function dbErrorText(e) {
    switch (e && e.code) {
      case 'quota_exceeded': return '保存できる記録の上限に達しました。不要な記録を削除してください。';
      case 'resource_exhausted': return '保存の回数が多すぎます。少し待ってからもう一度お試しください。';
      case 'revoked': return '保存の権限がなくなりました。ページを開き直してください。';
      case 'unavailable': return '保存先に接続できません。通信状態を確認してください。';
      default: return '保存に失敗しました（' + ((e && (e.code || e.message)) || '不明なエラー') + '）。';
    }
  }

  function reportSaveError(e) {
    console.error(e);
    setBanner(dbErrorText(e), true);
  }

  let garageTimer = null;
  let garageDirty = false;

  function saveGarage(delay) {
    if (!ready) return;
    garageDirty = true;
    clearTimeout(garageTimer);
    garageTimer = setTimeout(flushGarage, delay || 0);
  }

  function flushGarage() {
    garageTimer = null;
    const body = clone(garage);
    return serial('garage', () => garageRef.set(body)).then(
      () => { if (!garageTimer && !chains.has('garage')) garageDirty = false; },
      (e) => { garageDirty = false; reportSaveError(e); },
    );
  }

  function recordBody(r) {
    const body = { vehicleId: r.vehicleId, createdAt: r.createdAt || Date.now(), files: r.files || [] };
    RECORD_FIELDS.forEach((f) => { body[f] = r[f] ?? ''; });
    return body;
  }

  function writeRecord(r) {
    const body = recordBody(r);
    return serial('r:' + r.id, () => recordsCol.doc(r.id).set(body));
  }

  const deleting = new Set();
  function deleteRecordDoc(id) {
    deleting.add(id);
    const p = serial('r:' + id, () => recordsCol.doc(id).delete());
    p.then(() => deleting.delete(id), () => deleting.delete(id));
    return p;
  }

  // どこからも参照されなくなったアセットを消す（車両・記録を削除したときだけ）
  function isReferenced(assetId) {
    return garage.vehicles.some((v) => v.info.photo === assetId) ||
      records.some((r) => (r.files || []).some((f) => f.id === assetId));
  }
  async function releaseAssets(ids) {
    if (!rt.assets) return;
    for (const id of new Set(ids.filter(Boolean))) {
      if (isReferenced(id) || String(id).startsWith('data:')) continue;
      try { await rt.assets.delete(id); } catch (e) { console.warn('asset delete', e); }
    }
    refreshStorage();
  }

  async function uploadAsset(blob, type) {
    if (blob.size > ASSET_MAX_BYTES) throw { code: 'too_large' };
    let lastErr;
    for (let i = 0; i < 2; i++) {
      try {
        return await rt.assets.upload(blob, type ? { type } : undefined);
      } catch (e) {
        lastErr = e;
        if (e && e.code === 'store_unavailable' && i === 0) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  }

  function assetErrorText(e) {
    switch (e && e.code) {
      case 'too_large': return 'ファイルが大きすぎます（1 ファイル 20MB まで）。';
      case 'unsupported_type': return 'この形式のファイルは保存できません（JPEG・PNG・WebP・GIF・PDF のみ）。';
      case 'quota_or_state': return '保存容量の上限に達しました。不要な記録や書類を削除してください。';
      case 'rate_limited': return '保存が混み合っています。少し待ってからもう一度お試しください。';
      case 'upstream_auth': return 'ログインし直してから、もう一度お試しください。';
      default: return '書類を保存できませんでした（' + ((e && (e.code || e.message)) || '不明なエラー') + '）。';
    }
  }

  async function refreshStorage() {
    if (!rt.assets) return;
    try {
      const { usage } = await rt.assets.list();
      $('#storageMeter').hidden = false;
      $('#storageText').textContent =
        `写真・書類の保存容量: ${fmtBytes(usage.bytes)} / ${fmtBytes(usage.maxBytes)}（${usage.files} / ${usage.maxFiles} ファイル）`;
      $('#storageBar').style.width = Math.min(100, (usage.bytes / usage.maxBytes) * 100).toFixed(1) + '%';
    } catch (e) {
      console.warn('assets.list', e);
    }
  }

  // ---------- 画像処理 ----------
  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした')); };
      img.src = url;
    });
  }

  function canvasToBlob(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('画像を変換できませんでした'))), 'image/jpeg', quality);
    });
  }

  async function resizeToJpeg(blob, max, quality) {
    const img = await loadImage(blob);
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // 透過 PNG を黒くしない
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvasToBlob(canvas, quality);
  }

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.onload = resolve;
      s.onerror = () => reject(new Error('ライブラリを読み込めませんでした: ' + url));
      document.head.append(s);
    });
  }

  let pdfjsPromise = null;
  function loadPdfjs() {
    if (!pdfjsPromise) {
      // ワーカーは通常のスクリプトとして先に読み込み、メインスレッドで動かす（別オリジンの Worker は作れないため）
      pdfjsPromise = loadScript(PDFJS_WORKER_URL)
        .then(() => loadScript(PDFJS_URL))
        .then(() => {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
          return window.pdfjsLib;
        })
        .catch((e) => { pdfjsPromise = null; throw e; });
    }
    return pdfjsPromise;
  }

  // PDF の各ページを JPEG 画像にする（Claude には画像で渡す）
  async function pdfToImages(file, maxPages) {
    const pdfjs = await loadPdfjs();
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const out = [];
    const n = Math.min(pdf.numPages, maxPages);
    for (let i = 1; i <= n; i++) {
      const page = await pdf.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(3, 2000 / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      out.push(await canvasToBlob(canvas, 0.85));
    }
    return { images: out, total: pdf.numPages };
  }

  function isPdf(file) {
    return file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  }

  // 書類ファイルを保存用の形にする（写真は縮小 JPEG、PDF はそのまま）
  async function prepareDoc(file) {
    if (isPdf(file)) return { blob: file, kind: 'pdf', type: 'application/pdf', name: file.name || '書類.pdf' };
    const blob = await resizeToJpeg(file, DOC_MAX, 0.85);
    return { blob, kind: 'image', type: 'image/jpeg', name: file.name || '書類.jpg' };
  }

  // ---------- 車両 ----------
  function renderVehicleSelect() {
    const sel = $('#vehicleSelect');
    sel.innerHTML = '';
    garage.vehicles.forEach((v, i) => sel.append(el('option', { value: v.id, text: vehicleLabel(v, i) })));
    sel.value = current().id;
    $('#deleteVehicleBtn').disabled = garage.vehicles.length <= 1;
  }

  function renderVehicleForm(openIfEmpty) {
    const info = current().info;
    const form = $('#vehicleForm');
    VEHICLE_FIELDS.forEach(([key]) => {
      const input = form.elements[key];
      if (document.activeElement !== input) input.value = info[key] ?? '';
    });
    if (openIfEmpty) $('.vehicle-edit').open = !(info.name || info.plate);
    renderVehicleSummary();
  }

  function renderPhoto() {
    const photo = current().info.photo;
    const img = $('#photoImg');
    img.hidden = !photo;
    if (photo) {
      const src = String(photo).startsWith('data:') ? photo : blobUrl(photo);
      if (img.getAttribute('src') !== src) img.src = src;
    } else {
      img.removeAttribute('src');
    }
    $('#photoPick').hidden = !!photo;
    $('#photoPick').disabled = !rt.assets;
    $('#photoPick').textContent = rt.assets ? '車体の写真を登録' : '写真の登録は編集できる人だけが使えます';
    $('#photoActions').hidden = !photo || !rt.assets;
  }

  $('#photoImg').addEventListener('error', () => {
    if (current().info.photo) $('#photoImg').alt = '車体の写真（読み込めませんでした）';
  });

  function renderVehicleSummary() {
    const info = current().info;
    renderPhoto();
    const parts = (info.plate || '').trim().split(/\s+/).filter(Boolean);
    const plate = $('#plateView');
    const region = parts.length >= 4 ? parts.slice(0, 2).join(' ') : '';
    const serial = parts.length >= 4 ? parts.slice(2).join(' ') : parts.join(' ');
    plate.querySelector('.plate-region').textContent = region;
    plate.querySelector('.plate-serial').textContent = serial || '登録番号 未入力';
    plate.classList.toggle('is-empty', !serial);
    plate.setAttribute('aria-label', '登録番号 ' + (parts.join(' ') || '未入力'));

    const title = [info.maker, info.name].filter(Boolean).join(' ');
    $('#vehicleTitle').textContent = title || '車両情報を入力してください';
    $('#factModel').textContent = info.model || '—';
    $('#factFirstReg').textContent = info.firstRegistration ? info.firstRegistration.replace('-', '年') + '月' : '—';

    const exp = $('#factInspection');
    exp.className = '';
    exp.textContent = '—';
    if (info.inspectionExpiry) {
      const left = A.daysBetween(today(), info.inspectionExpiry);
      let note = '';
      if (left !== null) {
        if (left < 0) { note = `（${-left}日超過）`; exp.className = 'alert'; }
        else if (left <= 60) { note = `（あと${left}日）`; exp.className = 'alert'; }
        else note = `（あと${left}日）`;
      }
      exp.textContent = info.inspectionExpiry.replace(/-/g, '/') + note;
    }
  }

  $('#photoPick').addEventListener('click', () => $('#photoInput').click());
  $('#photoChange').addEventListener('click', () => $('#photoInput').click());

  $('#photoInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file || !rt.assets) return;
    const v = current();
    const before = v.info.photo;
    setBanner('写真を保存しています…');
    try {
      const blob = await resizeToJpeg(file, PHOTO_MAX, 0.85);
      const res = await uploadAsset(blob, 'image/jpeg');
      v.info.photo = res.id;
      renderPhoto();
      saveGarage(0);
      setBanner('');
      if (before) releaseAssets([before]);
      else refreshStorage();
    } catch (err) {
      console.error(err);
      setBanner(err && err.code ? assetErrorText(err) : (err.message || '写真を保存できませんでした') + '。JPEG・PNG などの画像を選んでください。', true);
    }
  });

  $('#photoRemove').addEventListener('click', async () => {
    if (!(await confirmBox('登録した車体の写真を削除しますか？', '削除', true))) return;
    const v = current();
    const before = v.info.photo;
    delete v.info.photo;
    renderPhoto();
    saveGarage(0);
    releaseAssets([before]);
  });

  $('#vehicleForm').addEventListener('input', (e) => {
    const name = e.target.name;
    if (!name) return;
    current().info[name] = e.target.value;
    saveGarage(700);
    if (name === 'name' || name === 'maker') renderVehicleSelect();
    renderVehicleSummary();
  });
  $('#vehicleForm').addEventListener('submit', (e) => e.preventDefault());

  $('#vehicleSelect').addEventListener('change', (e) => {
    garage.currentId = e.target.value;
    filter = '';
    saveGarage(0);
    renderAll(true);
  });

  $('#addVehicleBtn').addEventListener('click', () => {
    const v = { id: newId(), info: {} };
    garage.vehicles.push(v);
    garage.currentId = v.id;
    filter = '';
    saveGarage(0);
    renderAll(true);
    $('#vehicleForm').elements.name.focus();
  });

  $('#deleteVehicleBtn').addEventListener('click', async () => {
    if (garage.vehicles.length <= 1) return;
    const v = current();
    const recs = currentRecords();
    const label = vehicleLabel(v, garage.vehicles.indexOf(v));
    const ok = await confirmBox(`「${label}」と、そのメンテナンス履歴 ${recs.length} 件・保存した写真や書類を削除します。元に戻せません。よろしいですか？`, '削除する', true);
    if (!ok) return;
    const assetIds = [v.info.photo].concat(...recs.map((r) => (r.files || []).map((f) => f.id)));
    garage.vehicles = garage.vehicles.filter((x) => x.id !== v.id);
    garage.currentId = garage.vehicles[0].id;
    const ids = new Set(recs.map((r) => r.id));
    records = records.filter((r) => !ids.has(r.id));
    saveGarage(0);
    renderAll(true);
    setBanner(`削除しています… (0 / ${recs.length})`);
    let n = 0;
    for (const r of recs) {
      try { await deleteRecordDoc(r.id); } catch (e) { reportSaveError(e); return; }
      setBanner(`削除しています… (${++n} / ${recs.length})`);
    }
    setBanner('');
    releaseAssets(assetIds);
  });

  // ---------- メンテナンス履歴 ----------
  function visibleRecords() {
    const recs = currentRecords().filter((r) =>
      (!filter || (r.content || '').trim() === filter) && A.matchesQuery(r, query));
    return A.sortRecords(recs, sort.key, sort.dir);
  }

  const MANUAL = '__manual__';

  function createPicker(field, placeholder) {
    const wrap = el('div', { className: 'picker', 'data-f': field });
    const select = el('select', { 'aria-label': field === 'content' ? 'メンテナンス内容' : '使用部品' });
    const input = el('input', { type: 'text', placeholder, className: 'picker-manual', 'aria-label': placeholder });
    let options = [];
    let manual = false;

    function build() {
      select.innerHTML = '';
      select.append(el('option', { value: '', text: '（選択）' }));
      options.forEach((o) => select.append(el('option', { value: o, text: o })));
      select.append(el('option', { value: MANUAL, text: '✎ 手入力…' }));
    }
    function sync() {
      select.value = manual ? MANUAL : (options.includes(wrap.pending) ? wrap.pending : '');
      input.hidden = !manual;
    }

    wrap.getValue = () => (manual ? input.value.trim() : select.value);
    wrap.isManual = () => manual;
    wrap.setValue = (v) => {
      v = v || '';
      manual = !!v && !options.includes(v);
      wrap.pending = manual ? '' : v;
      input.value = manual ? v : '';
      sync();
    };
    wrap.setOptions = (list) => {
      const cur = wrap.getValue();
      const wasManual = manual;
      options = list.slice();
      build();
      wrap.setValue(wasManual ? cur : (options.includes(cur) ? cur : ''));
    };

    select.addEventListener('change', () => {
      manual = select.value === MANUAL;
      wrap.pending = manual ? '' : select.value;
      input.hidden = !manual;
      if (manual) input.focus();
    });

    wrap.append(select, input);
    build();
    sync();
    return wrap;
  }

  function contentOptions() {
    return Array.from(new Set(A.uniqueContents(currentRecords()).concat(PRESET_CONTENTS)));
  }
  function partsOptions(content, extra) {
    const list = A.partsFor(currentRecords(), content);
    if (extra && !list.includes(extra)) list.push(extra);
    return list;
  }

  const inputPickers = {
    content: createPicker('content', '内容を入力'),
    parts: createPicker('parts', '部品を入力'),
  };
  $('#inputRow [data-slot="content"]').append(inputPickers.content);
  $('#inputRow [data-slot="parts"]').append(inputPickers.parts);

  function refreshInputParts() {
    inputPickers.parts.setOptions(partsOptions(inputPickers.content.getValue()));
  }
  inputPickers.content.addEventListener('change', refreshInputParts);

  function renderContentOptions() {
    const contents = A.uniqueContents(currentRecords());
    inputPickers.content.setOptions(contentOptions());
    refreshInputParts();

    const fsel = $('#filterContent');
    fsel.innerHTML = '';
    fsel.append(el('option', { value: '', text: '（すべて）' }));
    contents.forEach((c) => fsel.append(el('option', { value: c, text: c })));
    if (filter && !contents.includes(filter)) filter = '';
    fsel.value = filter;

    const isel = $('#intervalContent');
    const prev = isel.value;
    isel.innerHTML = '';
    if (!contents.length) isel.append(el('option', { value: '', text: '（記録がありません）' }));
    contents.forEach((c) => isel.append(el('option', { value: c, text: c })));
    if (contents.includes(prev)) isel.value = prev;
  }

  function cellPicker(record, field) {
    const picker = createPicker(field, field === 'content' ? '内容を入力' : '部品を入力');
    const opts = contentOptions();
    picker.setOptions(field === 'content'
      ? opts.concat(record.content && !opts.includes(record.content) ? [record.content] : [])
      : partsOptions(record.content, record.parts));
    picker.setValue(record[field] || '');
    return el('td', null, [picker]);
  }

  function cellInput(record, field) {
    const attrs = { 'data-f': field, 'aria-label': field };
    if (field === 'date') attrs.type = 'date';
    else if (NUMBER_FIELDS.has(field)) Object.assign(attrs, { type: 'number', min: '0', step: '1' });
    const input = el('input', attrs);
    input.value = record[field] ?? '';
    return el('td', null, [input]);
  }

  function renderRecords() {
    const body = $('#recordBody');
    body.innerHTML = '';
    const recs = visibleRecords();

    recs.forEach((r) => {
      const tr = el('tr', { 'data-id': r.id });
      tr.append(cellInput(r, 'date'), cellInput(r, 'odometer'), cellPicker(r, 'content'), cellPicker(r, 'parts'),
        cellInput(r, 'partsCost'), cellInput(r, 'laborCost'));
      tr.append(el('td', { className: 'num total', text: yen(A.recordTotal(r)) }));
      tr.append(cellInput(r, 'note'));
      const n = (r.files || []).length;
      tr.append(el('td', null, [el('button', {
        type: 'button',
        className: 'small doc-btn' + (n ? '' : ' none'),
        'data-action': 'docs',
        'aria-label': n ? `書類 ${n} 件を表示` : '書類を追加',
        text: n ? `📄 ${n}` : '＋',
      })]));
      tr.append(el('td', null, [el('button', { type: 'button', className: 'danger small', 'data-action': 'delete', text: '削除' })]));
      body.append(tr);
    });

    if (!recs.length) {
      body.append(el('tr', { className: 'empty' }, [
        el('td', {
          colspan: '10',
          text: currentRecords().length ? '該当する記録がありません。' : 'まだ記録がありません。上の行に入力して「追加」を押すか、「写真・PDFから読み取り」で明細書から登録してください。',
        }),
      ]));
    }

    renderTotals(recs);
    renderSortIndicators();
  }

  // 他の端末からの更新で表を描き直すとき、入力中のセルのフォーカスを戻す
  function renderRecordsKeepFocus() {
    const a = document.activeElement;
    const tr = a && a.closest ? a.closest('#recordBody tr[data-id]') : null;
    let key = null;
    if (tr) {
      const f = a.closest('[data-f]');
      key = { id: tr.dataset.id, f: f && f.dataset.f, tag: a.tagName.toLowerCase(), action: a.dataset.action };
    }
    renderRecords();
    if (!key) return;
    const row = $(`#recordBody tr[data-id="${CSS.escape(key.id)}"]`);
    if (!row) return;
    let target = null;
    if (key.action) target = row.querySelector(`[data-action="${key.action}"]`);
    else if (key.f) {
      const holder = row.querySelector(`[data-f="${key.f}"]`);
      target = holder && (holder.matches(key.tag) ? holder : holder.querySelector(key.tag));
    }
    if (target && !target.hidden) target.focus();
  }

  function renderTotals(recs) {
    const parts = recs.reduce((s, r) => s + (A.toNumber(r.partsCost) || 0), 0);
    const labor = recs.reduce((s, r) => s + (A.toNumber(r.laborCost) || 0), 0);
    $('#rowCount').textContent = recs.length;
    $('#sumParts').textContent = yen(parts);
    $('#sumLabor').textContent = yen(labor);
    $('#sumTotal').textContent = yen(parts + labor);
  }

  function renderSortIndicators() {
    document.querySelectorAll('#recordTable th[data-sort]').forEach((th) => {
      th.classList.toggle('sorted-asc', th.dataset.sort === sort.key && sort.dir === 'asc');
      th.classList.toggle('sorted-desc', th.dataset.sort === sort.key && sort.dir === 'desc');
    });
    const opt = sort.key + ':' + sort.dir;
    const sel = $('#sortSelect');
    sel.value = Array.from(sel.options).some((o) => o.value === opt) ? opt : '';
  }

  function findRecord(id) {
    return records.find((r) => r.id === id);
  }

  // 既存行の編集
  $('#recordBody').addEventListener('change', (e) => {
    const input = e.target.closest('[data-f]');
    const tr = input && input.closest('tr[data-id]');
    if (!tr) return;
    const rec = findRecord(tr.dataset.id);
    if (!rec) return;
    const field = input.dataset.f;
    const value = input.getValue ? input.getValue() : (field === 'content' ? input.value.trim() : input.value);
    if (input.isManual && input.isManual() && !value) return; // 「手入力」を選んだだけの間は保存しない
    if (field === 'content' && !value) {
      renderRecords();
      return;
    }
    if (rec[field] === value) return;
    rec[field] = value;
    writeRecord(rec).catch(reportSaveError);
    tr.querySelector('.total').textContent = yen(A.recordTotal(rec));
    renderTotals(visibleRecords());
    if (field === 'content') {
      renderContentOptions();
      const partsPicker = tr.querySelector('.picker[data-f="parts"]');
      partsPicker.setOptions(partsOptions(rec.content, rec.parts));
      partsPicker.setValue(rec.parts || '');
    }
    renderAnalysis();
  });

  $('#recordBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    const rec = findRecord(id);
    if (!rec) return;
    if (btn.dataset.action === 'docs') {
      openDocs(rec.id);
      return;
    }
    const n = (rec.files || []).length;
    const ok = await confirmBox(`${rec.date || '日付なし'}「${rec.content || ''}」の記録を削除しますか？` + (n ? `\n添付した書類 ${n} 件も削除されます。` : ''), '削除', true);
    if (!ok) return;
    records = records.filter((r) => r.id !== id);
    renderContentOptions();
    renderRecords();
    renderAnalysis();
    try {
      await deleteRecordDoc(id);
    } catch (err) {
      reportSaveError(err);
      return;
    }
    releaseAssets((rec.files || []).map((f) => f.id));
  });

  // 新規入力行
  const inputRow = $('#inputRow');

  function readInputRow() {
    const rec = {};
    inputRow.querySelectorAll('[data-f]').forEach((i) => {
      rec[i.dataset.f] = i.getValue ? i.getValue() : i.value;
    });
    return rec;
  }

  inputRow.addEventListener('input', () => {
    $('#inputTotal').textContent = yen(A.recordTotal(readInputRow()));
  });
  inputRow.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault();
      addRecord();
    }
  });
  $('#addRecordBtn').addEventListener('click', addRecord);

  function flashInvalid(node, message) {
    setBanner(message, true);
    node.focus();
    setTimeout(() => { if ($('#banner').textContent === message) setBanner(''); }, 4000);
  }

  function addRecord() {
    const rec = readInputRow();
    if (!rec.date) return flashInvalid(inputRow.querySelector('[data-f="date"]'), '日付を入力してください。');
    if (!rec.content) return flashInvalid(inputRow.querySelector('[data-f="content"] select'), 'メンテナンス内容を選択または入力してください。');
    const full = Object.assign(rec, { id: newId(), vehicleId: current().id, createdAt: Date.now(), files: [] });
    records.push(full);
    writeRecord(full).catch(reportSaveError);
    inputRow.querySelectorAll('[data-f]').forEach((i) => {
      if (i.dataset.f === 'date') return;
      if (i.setValue) i.setValue('');
      else i.value = '';
    });
    $('#inputTotal').textContent = '0';
    renderContentOptions();
    renderRecords();
    renderAnalysis();
    inputRow.querySelector('[data-f="odometer"]').focus();
  }

  // 並び替え・絞り込み・検索
  document.querySelectorAll('#recordTable th[data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (sort.key === key) sort.dir = sort.dir === 'asc' ? 'desc' : 'asc';
      else sort = { key, dir: key === 'date' ? 'desc' : 'asc' };
      renderRecords();
    });
  });
  $('#sortSelect').addEventListener('change', (e) => {
    const [key, dir] = e.target.value.split(':');
    sort = { key, dir };
    renderRecords();
  });
  $('#filterContent').addEventListener('change', (e) => {
    filter = e.target.value;
    renderRecords();
  });
  $('#searchText').addEventListener('input', (e) => {
    query = e.target.value;
    renderRecords();
  });

  // ---------- 間隔分析 ----------
  function renderIntervalDetail() {
    const box = $('#intervalDetail');
    box.innerHTML = '';
    const content = $('#intervalContent').value;
    if (!content) return;
    const info = A.intervalsFor(currentRecords(), content);

    const stats = el('div', { className: 'stats' });
    const stat = (label, value) => stats.append(el('div', { className: 'stat' }, [
      el('span', { className: 'stat-label', text: label }),
      el('span', { className: 'stat-value', text: value || '—' }),
    ]));
    stat('実施回数', info.count + '回');
    stat('平均間隔（期間）', A.formatDays(info.avgDays));
    stat('平均間隔（距離）', info.avgDistance !== null ? km(info.avgDistance) + ' km' : '');
    stat('最短 / 最長（期間）', info.minDays !== null ? `${info.minDays}日 / ${info.maxDays}日` : '');
    stat('最短 / 最長（距離）', info.minDistance !== null ? `${km(info.minDistance)} / ${km(info.maxDistance)} km` : '');
    stat('費用合計', yen(info.totalCost) + ' 円');
    box.append(stats);

    const table = el('table', { className: 'interval-table' });
    table.append(el('thead', null, [el('tr', null,
      ['#', '日付', '走行距離 (km)', '前回からの期間', '日数', '前回からの距離 (km)', '使用部品', '合計 (円)']
        .map((h) => el('th', { text: h })))]));
    const tb = el('tbody');
    info.rows.forEach((row, i) => {
      const r = row.record;
      tb.append(el('tr', null, [
        el('td', { className: 'num', text: String(i + 1) }),
        el('td', { text: r.date || '' }),
        el('td', { className: 'num', text: km(A.toNumber(r.odometer)) }),
        el('td', { text: i === 0 ? '（初回）' : row.period }),
        el('td', { className: 'num', text: row.days !== null ? row.days + '日' : '' }),
        el('td', { className: 'num', text: row.distance !== null ? km(row.distance) : '' }),
        el('td', { text: r.parts || '' }),
        el('td', { className: 'num', text: yen(A.recordTotal(r)) }),
      ]));
    });
    table.append(tb);
    box.append(el('div', { className: 'table-wrap' }, [table]));
  }

  function renderSummary() {
    const body = $('#summaryBody');
    body.innerHTML = '';
    const rows = A.summarize(currentRecords(), today());
    if (!rows.length) {
      body.append(el('tr', { className: 'empty' }, [el('td', { colspan: '8', text: 'まだ記録がありません。' })]));
      return;
    }
    rows.forEach((s) => {
      const since = [s.sincePeriod, s.sinceDistance !== null ? km(s.sinceDistance) + ' km' : ''].filter(Boolean).join(' / ');
      body.append(el('tr', null, [
        el('td', null, [el('a', { href: '#intervalDetail', 'data-content': s.content, text: s.content })]),
        el('td', { className: 'num', text: s.count + '回' }),
        el('td', { text: s.last.date || '' }),
        el('td', { className: 'num', text: km(A.toNumber(s.last.odometer)) }),
        el('td', { text: A.formatDays(s.avgDays) }),
        el('td', { className: 'num', text: s.avgDistance !== null ? km(s.avgDistance) : '' }),
        el('td', { text: since }),
        el('td', { className: 'num', text: yen(s.totalCost) }),
      ]));
    });
  }

  $('#summaryBody').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-content]');
    if (!a) return;
    e.preventDefault();
    $('#intervalContent').value = a.dataset.content;
    renderIntervalDetail();
    $('#intervalContent').scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
  $('#intervalContent').addEventListener('change', renderIntervalDetail);

  function renderAnalysis() {
    renderIntervalDetail();
    renderSummary();
  }

  // ---------- ファイル保存（downloads） ----------
  async function offerFile(filename, data, statusSel) {
    if (!rt.downloads) {
      setStatus(statusSel, 'この画面ではファイルを保存できません。', true);
      return false;
    }
    try {
      await rt.downloads.save({ filename, data });
      return true;
    } catch (e) {
      const code = e && e.code;
      if (code === 'declined') return false;
      const msg = code === 'rate_limited' ? '保存の確認画面がすでに開いています。少し待ってからもう一度お試しください。'
        : code === 'host_unavailable' ? 'このアプリではファイルを保存できません。ブラウザかパソコンで開いてください。'
          : 'ファイルを保存できませんでした（' + (code || '不明なエラー') + '）。';
      setStatus(statusSel, msg, true);
      return false;
    }
  }

  // ---------- Excel 出力 ----------
  function toExcelDate(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : (s || '');
  }
  function numOrBlank(v) {
    const n = A.toNumber(v);
    return n === null ? '' : n;
  }
  function applyFormats(ws, { dateCols = [], numCols = [], fromRow = 0 }) {
    const range = XLSX.utils.decode_range(ws['!ref']);
    for (let R = fromRow; R <= range.e.r; R++) {
      dateCols.forEach((C) => {
        const cell = ws[XLSX.utils.encode_cell({ r: R, c: C })];
        if (cell && cell.t === 'd') cell.z = 'yyyy/mm/dd';
      });
      numCols.forEach((C) => {
        const cell = ws[XLSX.utils.encode_cell({ r: R, c: C })];
        if (cell && cell.t === 'n') cell.z = '#,##0';
      });
    }
  }

  let xlsxPromise = null;
  function loadXlsx() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (!xlsxPromise) xlsxPromise = loadScript(XLSX_URL).then(() => window.XLSX).catch((e) => { xlsxPromise = null; throw e; });
    return xlsxPromise;
  }

  function buildWorkbook() {
    const v = current();
    const recsAll = currentRecords();
    const wb = XLSX.utils.book_new();

    const aoa = [['自動車メンテナンス履歴'], []];
    VEHICLE_FIELDS.forEach(([key, name]) => {
      let val = v.info[key] ?? '';
      if (key === 'purchaseOdometer') val = numOrBlank(val);
      else if (key === 'purchaseDate' || key === 'inspectionExpiry') val = toExcelDate(val);
      aoa.push([name, val]);
    });
    aoa.push([]);
    if (filter) aoa.push(['絞り込み', filter]);
    if (query.trim()) aoa.push(['検索', query.trim()]);
    const headerRow = aoa.length;
    aoa.push(['日付', '走行距離 (km)', 'メンテナンス内容', '使用部品', '部品代 (円)', '工賃 (円)', '合計 (円)', '備考', '書類']);
    const recs = visibleRecords();
    recs.forEach((r) => {
      aoa.push([toExcelDate(r.date), numOrBlank(r.odometer), r.content || '', r.parts || '',
        numOrBlank(r.partsCost), numOrBlank(r.laborCost), A.recordTotal(r), r.note || '',
        (r.files || []).length ? (r.files || []).length + '件' : '']);
    });
    const first = headerRow + 2;
    const last = headerRow + 1 + recs.length;
    aoa.push(recs.length
      ? ['合計', '', '', '', { f: `SUM(E${first}:E${last})` }, { f: `SUM(F${first}:F${last})` }, { f: `SUM(G${first}:G${last})` }, '', '']
      : ['合計', '', '', '', 0, 0, 0, '', '']);

    const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
    if (recs.length) {
      const sums = [
        recs.reduce((s, r) => s + (A.toNumber(r.partsCost) || 0), 0),
        recs.reduce((s, r) => s + (A.toNumber(r.laborCost) || 0), 0),
        recs.reduce((s, r) => s + A.recordTotal(r), 0),
      ];
      [4, 5, 6].forEach((C, i) => {
        const cell = ws[XLSX.utils.encode_cell({ r: aoa.length - 1, c: C })];
        cell.t = 'n';
        cell.v = sums[i];
      });
    }
    applyFormats(ws, { dateCols: [0, 1], numCols: [1, 4, 5, 6] });
    ws['!cols'] = [{ wch: 20 }, { wch: 16 }, { wch: 26 }, { wch: 28 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 24 }, { wch: 8 }];
    ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: headerRow, c: 0 }, e: { r: headerRow + recs.length, c: 8 } }) };
    XLSX.utils.book_append_sheet(wb, ws, 'メンテナンス履歴');

    const iv = [['メンテナンス内容', '日付', '走行距離 (km)', '前回からの期間', '前回からの日数', '前回からの距離 (km)', '使用部品', '合計 (円)']];
    A.uniqueContents(recsAll).forEach((c) => {
      A.intervalsFor(recsAll, c).rows.forEach((row) => {
        const r = row.record;
        iv.push([c, toExcelDate(r.date), numOrBlank(r.odometer), row.days === null ? '（初回）' : row.period,
          row.days === null ? '' : row.days, row.distance === null ? '' : row.distance, r.parts || '', A.recordTotal(r)]);
      });
    });
    const ws2 = XLSX.utils.aoa_to_sheet(iv, { cellDates: true });
    applyFormats(ws2, { dateCols: [1], numCols: [2, 4, 5, 7], fromRow: 1 });
    ws2['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 18 }, { wch: 28 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, ws2, '間隔分析');

    const sm = [['メンテナンス内容', '回数', '前回実施日', '前回走行距離 (km)', '平均間隔（日）', '平均間隔（距離 km）', '前回からの経過日数', '前回からの経過距離 (km)', '費用合計 (円)']];
    A.summarize(recsAll, today()).forEach((s) => {
      sm.push([s.content, s.count, toExcelDate(s.last.date), numOrBlank(s.last.odometer),
        s.avgDays === null ? '' : Math.round(s.avgDays), s.avgDistance === null ? '' : Math.round(s.avgDistance),
        s.sinceDays === null ? '' : s.sinceDays, s.sinceDistance === null ? '' : s.sinceDistance, s.totalCost]);
    });
    const ws3 = XLSX.utils.aoa_to_sheet(sm, { cellDates: true });
    applyFormats(ws3, { dateCols: [2], numCols: [3, 4, 5, 6, 7, 8], fromRow: 1 });
    ws3['!cols'] = [{ wch: 26 }, { wch: 6 }, { wch: 12 }, { wch: 16 }, { wch: 14 }, { wch: 18 }, { wch: 18 }, { wch: 20 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(wb, ws3, '内容別サマリー');
    return wb;
  }

  $('#exportExcelBtn').addEventListener('click', async () => {
    const btn = $('#exportExcelBtn');
    btn.disabled = true;
    try {
      await loadXlsx();
      const wb = buildWorkbook();
      const data = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
      const v = current();
      const safe = vehicleLabel(v, garage.vehicles.indexOf(v)).replace(/[\\/:*?"<>|]/g, '_');
      await offerFile(`メンテナンス履歴_${safe}_${today()}.xlsx`, new Uint8Array(data), '#dataStatus');
    } catch (e) {
      console.error(e);
      setBanner('Excel ファイルを作れませんでした。通信状態を確認して、もう一度お試しください。', true);
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- バックアップ ----------
  $('#backupBtn').addEventListener('click', async () => {
    const data = {
      app: 'car-maintenance-history',
      version: 2,
      exportedAt: new Date().toISOString(),
      currentId: garage.currentId,
      vehicles: garage.vehicles.map((v) => ({
        id: v.id,
        info: clone(v.info),
        records: records.filter((r) => r.vehicleId === v.id).map((r) => {
          const o = { id: r.id };
          RECORD_FIELDS.forEach((f) => { o[f] = r[f] ?? ''; });
          if ((r.files || []).length) o.files = clone(r.files);
          return o;
        }),
      })),
    };
    setStatus('#dataStatus', '');
    const ok = await offerFile(`maintenance-backup_${today()}.json`, JSON.stringify(data, null, 2), '#dataStatus');
    if (ok) setStatus('#dataStatus', '保存しました（写真・書類そのものはこのページに保存されたままで、ファイルには含まれません）。');
  });

  function dataUrlToBlob(url) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
    if (!m) return null;
    const bin = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: m[1] || 'application/octet-stream' });
  }

  const ASSET_ID_RE = /^[0-9a-f]{32}$/i;

  $('#restoreInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let data;
    try {
      data = JSON.parse(await file.text());
      if (!data || !Array.isArray(data.vehicles) || !data.vehicles.length) throw new Error('形式が正しくありません');
    } catch (err) {
      setStatus('#dataStatus', '取り込めませんでした: ' + err.message, true);
      return;
    }
    const total = data.vehicles.reduce((s, v) => s + (Array.isArray(v.records) ? v.records.length : 0), 0);
    const ok = await confirmBox(`バックアップの ${data.vehicles.length} 台・${total} 件の記録を、車両として追加します。よろしいですか？`, '取り込む');
    if (!ok) return;

    // 何も入力していない最初の車両だけなら、それを置き換える
    const blank = garage.vehicles.length === 1 && !Object.values(garage.vehicles[0].info).some(Boolean) &&
      !records.some((r) => r.vehicleId === garage.vehicles[0].id);
    if (blank) garage.vehicles = [];

    const btn = $('#restoreInput');
    btn.disabled = true;
    let done = 0;
    try {
      const pending = [];
      for (const src of data.vehicles) {
        const info = {};
        VEHICLE_FIELDS.forEach(([k]) => { if (src.info && src.info[k] !== undefined && src.info[k] !== null) info[k] = String(src.info[k]); });
        const photo = src.info && src.info.photo;
        if (photo && typeof photo === 'string') {
          if (photo.startsWith('data:') && rt.assets) {
            try {
              const blob = dataUrlToBlob(photo);
              if (blob) info.photo = (await uploadAsset(blob, blob.type === 'image/png' ? 'image/png' : 'image/jpeg')).id;
            } catch (err) { console.warn('photo import', err); }
          } else if (ASSET_ID_RE.test(photo)) info.photo = photo;
        }
        const v = { id: newId(), info };
        garage.vehicles.push(v);
        (Array.isArray(src.records) ? src.records : []).forEach((r) => {
          const rec = { id: newId(), vehicleId: v.id, createdAt: Date.now(), files: [] };
          RECORD_FIELDS.forEach((f) => { rec[f] = r && r[f] !== undefined && r[f] !== null ? String(r[f]) : ''; });
          if (r && Array.isArray(r.files)) rec.files = r.files.filter((f) => f && ASSET_ID_RE.test(f.id)).map((f) => ({ id: f.id, kind: f.kind === 'pdf' ? 'pdf' : 'image', name: String(f.name || '') }));
          pending.push(rec);
        });
      }
      garage.currentId = garage.vehicles[garage.vehicles.length - data.vehicles.length].id;
      records.push(...pending);
      saveGarage(0);
      renderAll(true);
      for (const rec of pending) {
        await writeRecord(rec);
        done++;
        setStatus('#dataStatus', `取り込み中… ${done} / ${pending.length}`);
      }
      setStatus('#dataStatus', `${data.vehicles.length} 台・${pending.length} 件の記録を取り込みました。`);
      refreshStorage();
    } catch (err) {
      console.error(err);
      setStatus('#dataStatus', `取り込みの途中で失敗しました（${done} 件まで保存済み）。` + dbErrorText(err), true);
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- 書類の表示・追加 ----------
  let docRecordId = null;

  function openDocs(recordId) {
    docRecordId = recordId;
    setStatus('#docStatus', '');
    renderDocs();
    $('#docDialog').showModal();
  }

  function renderDocs() {
    const rec = findRecord(docRecordId);
    const view = $('#docView');
    view.innerHTML = '';
    if (!rec) {
      $('#docDialog').close();
      return;
    }
    $('#docRecordLabel').textContent = `${rec.date || '日付なし'}　${rec.content || ''}`;
    $('#docAddWrap').hidden = !rt.assets;
    const files = rec.files || [];
    if (!files.length) view.append(el('p', { className: 'hint', text: 'この記録に添付した書類はありません。' }));
    files.forEach((f, i) => {
      const url = blobUrl(f.id);
      const removeBtn = rt.assets
        ? el('button', { type: 'button', className: 'small danger', 'data-remove': String(i), text: '削除' })
        : null;
      const open = el('a', { href: url, target: '_blank', rel: 'noopener', text: '別のタブで開く' });
      const save = el('button', { type: 'button', className: 'small', 'data-save': String(i), text: '保存' });
      const caption = el('figcaption', null, [el('span', { text: f.name || (f.kind === 'pdf' ? 'PDF' : '写真') }), open, save].concat(removeBtn ? [removeBtn] : []));
      if (f.kind === 'pdf') {
        view.append(el('figure', null, [el('div', { className: 'pdf-card' }, [el('span', { className: 'tag', text: 'PDF' }), el('span', { text: f.name || '書類.pdf' })]), caption]));
      } else {
        const img = el('img', { src: url, alt: f.name || '明細書の写真', loading: 'lazy' });
        img.addEventListener('error', () => { img.alt = '（画像を読み込めませんでした）'; });
        view.append(el('figure', null, [img, caption]));
      }
    });
  }

  $('#docView').addEventListener('click', async (e) => {
    const rec = findRecord(docRecordId);
    if (!rec) return;
    const saveBtn = e.target.closest('[data-save]');
    if (saveBtn) {
      const f = rec.files[+saveBtn.dataset.save];
      try {
        const res = await fetch(blobUrl(f.id));
        if (!res.ok) throw new Error(res.status);
        const blob = await res.blob();
        const ext = f.kind === 'pdf' ? '.pdf' : '.jpg';
        const name = (f.name || '書類').replace(/\.[^.]+$/, '') + ext;
        await offerFile(name, blob, '#docStatus');
      } catch (err) {
        setStatus('#docStatus', '書類を読み込めませんでした。', true);
      }
      return;
    }
    const rmBtn = e.target.closest('[data-remove]');
    if (rmBtn) {
      const f = rec.files[+rmBtn.dataset.remove];
      if (!(await confirmBox(`「${f.name || '書類'}」をこの記録から削除しますか？`, '削除', true))) return;
      rec.files = rec.files.filter((x) => x !== f);
      renderDocs();
      renderRecordsKeepFocus();
      try {
        await writeRecord(rec);
        releaseAssets([f.id]);
      } catch (err) {
        reportSaveError(err);
      }
    }
  });

  $('#docAddInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files);
    e.target.value = '';
    const rec = findRecord(docRecordId);
    if (!rec || !files.length || !rt.assets) return;
    const added = [];
    try {
      for (const [i, file] of files.entries()) {
        setStatus('#docStatus', `保存中… ${i + 1} / ${files.length}`);
        const d = await prepareDoc(file);
        const res = await uploadAsset(d.blob, d.type);
        added.push({ id: res.id, kind: d.kind, name: d.name });
      }
    } catch (err) {
      console.error(err);
      setStatus('#docStatus', err && err.code ? assetErrorText(err) : (err.message || '保存できませんでした'), true);
    }
    if (!added.length) return;
    rec.files = (rec.files || []).concat(added);
    renderDocs();
    renderRecordsKeepFocus();
    try {
      await writeRecord(rec);
      if (!$('#docStatus').classList.contains('error')) setStatus('#docStatus', `${added.length} 件追加しました。`);
    } catch (err) {
      reportSaveError(err);
    }
    refreshStorage();
  });

  // ---------- 写真・PDF からの読み取り ----------
  const RULES = `添付した画像は、自動車の整備明細書・請求書・領収書・整備記録簿です（複数ページのこともあります）。読み取って、メンテナンス記録に登録するデータに整理してください。

## 整理のしかた
- 作業（メンテナンス内容）ごとに items を 1 件作ります。部品の行と、その作業の工賃・技術料の行は同じ作業にまとめます。どの作業の部品か分からない行は、最も関係の深い作業に含めます。
- 消費税・諸費用・値引きは作業として立てず、金額にも足しません。金額は書類に書かれた数字をそのまま使い、計算で作らないでください。読めない金額は null にします。
- parts（使用部品）には、書類にある品名・規格（オイルの粘度、タイヤサイズなど）・品番・数量を「、」区切りで残します。部品を後から検索するので、品番は省略しないでください。部品がなければ空文字にします。
- 車検・点検のように多数の作業がまとめて請求されている場合も、明細があれば作業ごとに分けます。
- 書類に書かれていないことは推測で埋めず、空文字または null にします。
- date は作業日（入庫日・納車日・請求日の順に優先）を YYYY-MM-DD で、odometer は走行距離（km）の整数で書きます。

## 出力形式
説明は付けず、次の形の JSON オブジェクトだけを返してください。

{
  "date": "作業日 YYYY-MM-DD",
  "odometer": 走行距離の整数 または null,
  "shop": "店舗・工場名",
  "items": [
    {
      "content": "メンテナンス内容",
      "parts": "品名 規格 品番 数量、品名 規格 品番 数量",
      "partsCost": 部品代の整数 または null,
      "laborCost": 工賃の整数 または null,
      "note": "補足"
    }
  ]
}
（上は形の説明です。値は書類から読み取ったものに置き換えてください）`;

  function buildPrompt() {
    const contents = A.uniqueContents(currentRecords());
    const parts = A.partsFor(currentRecords(), '').slice(0, 80);
    const extra = [];
    if (contents.length) extra.push('## 登録済みのメンテナンス内容\n同じ作業はこの表記に合わせてください。\n' + contents.map((c) => '- ' + c).join('\n'));
    if (parts.length) extra.push('## 登録済みの使用部品\n同じ部品はこの表記に合わせてください。\n' + parts.map((p) => '- ' + p).join('\n'));
    return [RULES].concat(extra).join('\n\n');
  }

  let scanFiles = []; // { file, kind, name, thumb, assetId? }
  let scanCtl = null;

  function maxImages() {
    return (rt.imageCaps && rt.imageCaps.maxCount) || 5;
  }

  function renderScanFiles() {
    const list = $('#scanFileList');
    list.innerHTML = '';
    scanFiles.forEach((f, i) => {
      const thumb = f.kind === 'pdf'
        ? el('span', { className: 'thumb', text: 'PDF' })
        : el('img', { className: 'thumb', src: f.thumb, alt: '' });
      list.append(el('li', null, [
        thumb,
        el('span', { className: 'fname', text: f.name, title: f.name }),
        el('button', { type: 'button', className: 'small', 'data-i': String(i), 'aria-label': f.name + ' を外す', text: '×' }),
      ]));
    });
    $('#scanReadBtn').disabled = !scanFiles.length || !rt.imageCaps || !!scanCtl;
  }

  $('#scanFileList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b || scanCtl) return;
    const [f] = scanFiles.splice(+b.dataset.i, 1);
    if (f && f.thumb) URL.revokeObjectURL(f.thumb);
    renderScanFiles();
  });

  $('#scanInput').addEventListener('change', (e) => {
    const files = Array.from(e.target.files);
    e.target.value = '';
    const skipped = [];
    files.forEach((file) => {
      if (isPdf(file)) scanFiles.push({ file, kind: 'pdf', name: file.name || '書類.pdf' });
      else if (/^image\/(jpeg|png|webp|gif)$/.test(file.type)) scanFiles.push({ file, kind: 'image', name: file.name || '写真', thumb: URL.createObjectURL(file) });
      else skipped.push(file.name);
    });
    setStatus('#scanFileStatus', skipped.length ? `読み込めない形式のため外しました: ${skipped.join('、')}（JPEG・PNG・WebP・GIF・PDF を選んでください）` : '', !!skipped.length);
    renderScanFiles();
  });

  function sampleErrorText(e) {
    switch (e && e.code) {
      case 'cancelled': return '読み取りを中止しました。';
      case 'not_granted': return 'Claude の利用が許可されなかったため読み取れません。下の「Claude アプリで読み取って貼り付ける」を使ってください。';
      case 'sampling_disabled':
      case 'not_declared':
      case 'capability_disabled':
      case 'capability_removed':
      case 'images_unavailable': return 'この画面では Claude で画像を読み取れません。下の「Claude アプリで読み取って貼り付ける」を使ってください。';
      case 'rate_limited': return e.reason === 'usage_limit'
        ? 'Claude の利用上限に達しました。時間をおいてから、もう一度お試しください。'
        : '混み合っています。少し待ってから、もう一度お試しください。';
      case 'session_expired': return 'ログインの有効期限が切れました。claude.ai にログインし直してください。';
      case 'image_rejected': return '画像を読み込めませんでした。別の写真を選ぶか、枚数を減らしてください。';
      case 'invalid_json': return '読み取り結果の形式が崩れていました。もう一度「読み取る」を押してください。';
      case 'refused': return 'この書類は読み取れませんでした。別の写真でお試しください。';
      case 'empty_completion': return '読み取り結果が空でした。写真を見直して、もう一度お試しください。';
      case 'prompt_too_large': return '送る内容が大きすぎます。枚数を減らしてください。';
      default: return '読み取りに失敗しました。もう一度お試しください。';
    }
  }

  function setScanBusy(busy) {
    $('#scanStopBtn').hidden = !busy;
    $('#scanInput').disabled = busy;
    $('#scanRegisterBtn').disabled = busy;
    renderScanFiles();
  }

  $('#scanReadBtn').addEventListener('click', async () => {
    if (!scanFiles.length || !rt.sample || scanCtl) return;
    const ctl = new AbortController();
    scanCtl = ctl;
    setScanBusy(true);
    $('#scanResult').hidden = true;
    let timer = null;
    try {
      setStatus('#scanStatus', '書類を画像にしています…');
      const max = maxImages();
      const images = [];
      let dropped = 0;
      for (const f of scanFiles) {
        if (ctl.signal.aborted) throw { code: 'cancelled' };
        const room = max - images.length;
        if (f.kind === 'pdf') {
          if (room <= 0) { dropped++; continue; }
          const { images: pages, total } = await pdfToImages(f.file, room);
          images.push(...pages);
          dropped += total - pages.length;
        } else {
          if (room <= 0) { dropped++; continue; }
          images.push(await resizeToJpeg(f.file, DOC_MAX, 0.85));
        }
      }
      if (ctl.signal.aborted) throw { code: 'cancelled' };
      const started = Date.now();
      const tick = () => setStatus('#scanStatus', `Claude が読み取っています… ${Math.round((Date.now() - started) / 1000)} 秒` +
        (dropped ? `（上限 ${max} ページを超えた ${dropped} ページは読み取りません）` : ''));
      tick();
      timer = setInterval(tick, 1000);
      const value = await rt.sample.json(buildPrompt(), { images, modelTier: 'default', signal: ctl.signal });
      const result = A.parseScanResult(JSON.stringify(value));
      renderResult(result);
      setStatus('#scanStatus', result.items.length
        ? `${result.items.length} 件の作業を読み取りました。下で確認してください。`
        : '作業が 1 件も見つかりませんでした。書類の写真を確認してください。', !result.items.length);
    } catch (e) {
      console.error(e);
      const text = e && e.code ? sampleErrorText(e) : (e && e.message) || '読み取りに失敗しました。';
      setStatus('#scanStatus', text, e && e.code !== 'cancelled');
      if (e && ['not_granted', 'sampling_disabled', 'images_unavailable', 'not_declared', 'capability_disabled', 'capability_removed'].includes(e.code)) {
        showPasteBox();
      }
    } finally {
      clearInterval(timer);
      scanCtl = null;
      setScanBusy(false);
    }
  });

  $('#scanStopBtn').addEventListener('click', () => { if (scanCtl) scanCtl.abort(); });

  function showPasteBox() {
    $('#promptText').value = buildPrompt();
    $('#pasteBox').hidden = false;
  }

  $('#pasteImportBtn').addEventListener('click', () => {
    const text = $('#pasteText').value;
    if (!text.trim()) {
      setStatus('#scanStatus', 'Claude の返答を貼り付けてください。', true);
      return;
    }
    try {
      const result = A.parseScanResult(text);
      renderResult(result);
      setStatus('#scanStatus', result.items.length ? `${result.items.length} 件の作業を取り込みました。下で確認してください。` : '作業が 1 件も見つかりませんでした。', !result.items.length);
    } catch (err) {
      setStatus('#scanStatus', err.message, true);
    }
  });

  function field(type, value, attrs) {
    const input = document.createElement('input');
    input.type = type;
    if (type === 'number') Object.assign(input, { min: '0', step: '1' });
    Object.entries(attrs || {}).forEach(([k, v]) => input.setAttribute(k, v));
    input.value = value ?? '';
    return input;
  }

  function fillDatalist(sel, values) {
    const dl = $(sel);
    dl.innerHTML = '';
    values.forEach((v) => dl.append(el('option', { value: v })));
  }

  function renderResult(result) {
    $('#scanDate').value = result.date || today();
    $('#scanOdometer').value = result.odometer ?? '';
    $('#scanShop').value = result.shop;
    fillDatalist('#scanContentList', A.uniqueContents(currentRecords()));
    fillDatalist('#scanPartsList', A.partsFor(currentRecords(), ''));
    const body = $('#scanBody');
    body.innerHTML = '';
    result.items.forEach((it) => {
      const check = field('checkbox', '', { 'aria-label': '登録する' });
      check.checked = true;
      body.append(el('tr', null, [
        el('td', null, [check]),
        el('td', null, [field('text', it.content, { 'data-f': 'content', list: 'scanContentList', 'aria-label': 'メンテナンス内容' })]),
        el('td', null, [field('text', it.parts, { 'data-f': 'parts', list: 'scanPartsList', 'aria-label': '使用部品' })]),
        el('td', null, [field('number', it.partsCost, { 'data-f': 'partsCost', 'aria-label': '部品代' })]),
        el('td', null, [field('number', it.laborCost, { 'data-f': 'laborCost', 'aria-label': '工賃' })]),
        el('td', null, [field('text', it.note, { 'data-f': 'note', 'aria-label': '備考' })]),
      ]));
    });
    $('#scanAll').checked = true;
    $('#scanKeepWrap').hidden = !rt.assets || !scanFiles.length;
    setStatus('#scanRegisterStatus', '');
    $('#scanResult').hidden = !result.items.length;
    if (result.items.length) $('#scanResult').scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  $('#scanAll').addEventListener('change', (e) => {
    $('#scanBody').querySelectorAll('input[type="checkbox"]').forEach((c) => { c.checked = e.target.checked; });
  });

  $('#scanRegisterBtn').addEventListener('click', async () => {
    const date = $('#scanDate').value;
    if (!date) {
      setStatus('#scanRegisterStatus', '日付を入力してください。', true);
      $('#scanDate').focus();
      return;
    }
    const shop = $('#scanShop').value.trim();
    const rows = [];
    for (const tr of $('#scanBody').querySelectorAll('tr')) {
      if (!tr.querySelector('input[type="checkbox"]').checked) continue;
      const get = (f) => tr.querySelector(`[data-f="${f}"]`).value.trim();
      if (!get('content')) {
        setStatus('#scanRegisterStatus', 'メンテナンス内容が空の行があります。入力するか、チェックを外してください。', true);
        tr.querySelector('[data-f="content"]').focus();
        return;
      }
      rows.push({
        date,
        odometer: $('#scanOdometer').value,
        content: get('content'),
        parts: get('parts'),
        partsCost: get('partsCost'),
        laborCost: get('laborCost'),
        note: [shop, get('note')].filter(Boolean).join(' / '),
      });
    }
    if (!rows.length) {
      setStatus('#scanRegisterStatus', '登録する行にチェックを入れてください。', true);
      return;
    }

    const btn = $('#scanRegisterBtn');
    btn.disabled = true;
    try {
      // 書類を保存（再試行のときは保存済みのものを使う）
      const files = [];
      if (rt.assets && !$('#scanKeepWrap').hidden && $('#scanKeep').checked) {
        for (const [i, f] of scanFiles.entries()) {
          if (!f.assetId) {
            setStatus('#scanRegisterStatus', `書類を保存しています… ${i + 1} / ${scanFiles.length}`);
            const d = await prepareDoc(f.file);
            const res = await uploadAsset(d.blob, d.type);
            f.assetId = res.id;
            f.savedKind = d.kind;
          }
          files.push({ id: f.assetId, kind: f.savedKind || f.kind, name: f.name });
        }
      }
      const vehicleId = current().id;
      const added = rows.map((r) => Object.assign(r, { id: newId(), vehicleId, createdAt: Date.now(), files: files.slice() }));
      records.push(...added);
      renderContentOptions();
      renderRecords();
      renderAnalysis();
      for (const [i, rec] of added.entries()) {
        setStatus('#scanRegisterStatus', `登録しています… ${i + 1} / ${added.length}`);
        await writeRecord(rec);
      }
      scanFiles.forEach((f) => { delete f.assetId; });
      $('#scanDialog').close();
      resetScan();
      setBanner(`${added.length} 件の記録を登録しました。`);
      setTimeout(() => { if ($('#banner').textContent.endsWith('登録しました。')) setBanner(''); }, 4000);
      refreshStorage();
    } catch (err) {
      console.error(err);
      setStatus('#scanRegisterStatus', err && ['too_large', 'unsupported_type', 'quota_or_state', 'rate_limited', 'upstream_auth', 'store_unavailable'].includes(err.code)
        ? assetErrorText(err) + '「書類を記録に添付して保存する」を外すと、書類なしで登録できます。'
        : (err && err.code ? dbErrorText(err) : (err.message || '登録できませんでした。')), true);
    } finally {
      btn.disabled = false;
    }
  });

  function resetScan() {
    scanFiles.forEach((f) => { if (f.thumb) URL.revokeObjectURL(f.thumb); });
    scanFiles = [];
    $('#scanBody').innerHTML = '';
    $('#scanResult').hidden = true;
    $('#pasteText').value = '';
    setStatus('#scanStatus', '');
    setStatus('#scanFileStatus', '');
    setStatus('#scanRegisterStatus', '');
    renderScanFiles();
  }

  $('#scanOpenBtn').addEventListener('click', () => {
    $('#scanMax').textContent = String(maxImages());
    if (!rt.imageCaps) {
      setStatus('#scanStatus', 'この画面では Claude で画像を読み取れません。下の「Claude アプリで読み取って貼り付ける」を使ってください。', true);
      showPasteBox();
    } else {
      $('#promptText').value = buildPrompt();
    }
    renderScanFiles();
    $('#scanDialog').showModal();
  });

  $('#scanDialog').addEventListener('close', () => { if (scanCtl) scanCtl.abort(); });

  // ---------- 描画 ----------
  function renderAll(openIfEmpty) {
    renderVehicleSelect();
    renderVehicleForm(openIfEmpty);
    renderContentOptions();
    renderRecords();
    renderAnalysis();
  }

  function normalizeGarage(data) {
    const vehicles = (Array.isArray(data && data.vehicles) ? data.vehicles : [])
      .filter((v) => v && typeof v.id === 'string')
      .map((v) => ({ id: v.id, info: Object.assign({}, v.info) }));
    if (!vehicles.length) vehicles.push({ id: DEFAULT_VEHICLE_ID, info: {} });
    const currentId = vehicles.some((v) => v.id === data.currentId) ? data.currentId : vehicles[0].id;
    return { vehicles, currentId };
  }

  function normalizeRecord(doc) {
    const d = doc.data() || {};
    const r = { id: doc.id, vehicleId: String(d.vehicleId || DEFAULT_VEHICLE_ID), createdAt: d.createdAt || 0 };
    RECORD_FIELDS.forEach((f) => { r[f] = d[f] === null || d[f] === undefined ? '' : String(d[f]); });
    r.files = Array.isArray(d.files) ? d.files.filter((f) => f && typeof f.id === 'string') : [];
    return r;
  }

  // ---------- 起動 ----------
  async function init() {
    renderAll(true);
    inputRow.querySelector('[data-f="date"]').value = today();

    if (!window.claude || typeof window.claude.use !== 'function') {
      setBanner('このページは claude.ai で開くと記録を保存できます。', true);
      return;
    }
    const use = (n) => Promise.resolve().then(() => window.claude.use(n)).catch(() => null);
    const [db, user, assets, sample, downloads] = await Promise.all(['db', 'user', 'assets', 'sample', 'downloads'].map(use));
    Object.assign(rt, { db, assets, sample, downloads });
    const uid = user ? await user.id().catch(() => null) : null;
    if (!db || !uid) {
      setBanner('記録を保存するには、claude.ai にログインした状態でこのページを開いてください。', true);
      return;
    }
    if (sample) {
      const caps = await sample.limits().catch(() => null);
      rt.imageCaps = caps && caps.images ? caps.images : null;
    }
    $('#scanInput').accept = rt.imageCaps ? rt.imageCaps.mediaTypes.concat(['application/pdf', '.pdf']).join(',') : $('#scanInput').accept;

    garageRef = db.doc('data/users/' + uid + '/garage');
    recordsCol = garageRef.collection('records');

    let garageConfirmed = false;
    let recordsConfirmed = false;
    const loadTimer = setTimeout(() => {
      if (!ready) setBanner('保存先にまだ接続できません。通信状態を確認してください（接続でき次第、表示されます）。', true);
    }, 10000);
    const maybeReady = () => {
      if (ready || !garageConfirmed || !recordsConfirmed) return;
      ready = true;
      clearTimeout(loadTimer);
      $('#main').inert = false;
      if (!$('#banner').classList.contains('error') || /接続/.test($('#banner').textContent)) setBanner('');
      renderAll(true);
    };

    garageRef.onSnapshot((snap) => {
      if (!snap.metadata.fromCache) garageConfirmed = true;
      if (!garageDirty) {
        const next = snap.exists ? normalizeGarage(snap.data()) : null;
        if (next && JSON.stringify(next) !== JSON.stringify(garage)) {
          const switched = next.currentId !== garage.currentId;
          garage = next;
          renderVehicleSelect();
          renderVehicleForm(switched || !ready);
          if (switched) {
            renderContentOptions();
            renderRecords();
            renderAnalysis();
          }
        }
      }
      maybeReady();
    }, (e) => {
      clearTimeout(loadTimer);
      setBanner('車両情報を読み込めませんでした。' + dbErrorText(e), true);
    });

    recordsCol.onSnapshot((snap) => {
      if (!snap.metadata.fromCache) recordsConfirmed = true;
      const local = new Map(records.map((r) => [r.id, r]));
      const next = snap.docs.filter((d) => !deleting.has(d.id)).map((d) => {
        // 書き込み待ちの記録は手元の内容を優先する
        if (chains.has('r:' + d.id) && local.has(d.id)) return local.get(d.id);
        return normalizeRecord(d);
      });
      // まだ届いていない、手元で追加したばかりの記録を残す
      const ids = new Set(next.map((r) => r.id));
      records.forEach((r) => { if (!ids.has(r.id) && chains.has('r:' + r.id)) next.push(r); });
      next.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      const changed = JSON.stringify(next) !== JSON.stringify(records);
      records = next;
      if (changed) {
        renderContentOptions();
        renderRecordsKeepFocus();
        renderAnalysis();
        if ($('#docDialog').open) renderDocs();
      }
      maybeReady();
    }, (e) => {
      clearTimeout(loadTimer);
      setBanner('メンテナンス履歴を読み込めませんでした。' + dbErrorText(e), true);
    });

    refreshStorage();
  }

  init();
})();
