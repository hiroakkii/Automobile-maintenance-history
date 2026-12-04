// 整備明細書などの写真・PDF を Claude API で読み取り、確認してから履歴に登録する
(function () {
  'use strict';

  const App = window.MaintenanceApp;
  const SDK = window.AnthropicSDK;
  const KEY_STORAGE = 'car-maintenance-history:anthropic-api-key';
  const MODEL = 'claude-opus-5-5';
  const IMAGE_MAX = 1568; // 長辺。これより大きい画像は API 側でも縮小されるため送る前に縮める

  const $ = (sel) => document.querySelector(sel);

  // 読み取り結果の形。作業（メンテナンス内容）ごとに 1 行
  const SCHEMA = {
    type: 'object',
    properties: {
      date: { type: 'string', description: '作業日（入庫日・納車日・請求日の順に優先）。YYYY-MM-DD。不明なら空文字' },
      odometer: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: '走行距離 km。不明なら null' },
      shop: { type: 'string', description: '整備した店舗・工場名。不明なら空文字' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'メンテナンス内容（作業名）' },
            parts: { type: 'string', description: '使用部品。品名・規格・品番・数量を「、」区切りで。部品がなければ空文字' },
            partsCost: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: 'この作業の部品代合計（円）' },
            laborCost: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: 'この作業の工賃・技術料合計（円）' },
            note: { type: 'string', description: '補足。なければ空文字' },
          },
          required: ['content', 'parts', 'partsCost', 'laborCost', 'note'],
          additionalProperties: false,
        },
      },
    },
    required: ['date', 'odometer', 'shop', 'items'],
    additionalProperties: false,
  };

  const SYSTEM_PROMPT = `あなたは自動車の整備明細書・請求書・領収書・整備記録簿を読み取り、個人のメンテナンス記録に登録するデータに整理する担当です。

- 作業（メンテナンス内容）ごとに items を 1 件作ります。部品の行と、その作業の工賃・技術料の行は同じ作業にまとめます。どの作業の部品か分からない行は、最も関係の深い作業に含めます。
- 消費税・諸費用・値引きは作業として立てず、金額にも足しません。金額は書類に書かれた数字をそのまま使い、計算で作らないでください。読めない金額は null にします。
- 使用部品には、書類にある品名・規格（オイルの粘度、タイヤサイズなど）・品番・数量を残します。部品を後から検索するので、品番は省略しないでください。
- 車検・点検のように多数の作業がまとめて請求されている場合も、明細があれば作業ごとに分けます。
- 書類に書かれていないことは推測で埋めず、空文字または null にします。`;

  // ---------- API キー ----------
  function getKey() {
    try { return localStorage.getItem(KEY_STORAGE) || ''; } catch (e) { return ''; }
  }

  function renderKey() {
    const has = !!getKey();
    $('#apiKeyStatus').textContent = has
      ? 'API キーはこのブラウザに保存済みです。変更する場合は新しいキーを入力して保存してください。'
      : '読み取りには Anthropic の API キーが必要です（Claude の有料プランとは別の、従量課金の契約です）。console.anthropic.com で発行したキーを入力してください。キーはこのブラウザ内だけに保存されます。';
    $('#apiKeyClear').hidden = !has;
    $('#apiKeyInput').value = '';
    updateRunButton();
  }

  $('#apiKeySave').addEventListener('click', () => {
    const v = $('#apiKeyInput').value.trim();
    if (!v) return;
    try { localStorage.setItem(KEY_STORAGE, v); } catch (e) { alert('API キーを保存できませんでした: ' + e.message); }
    renderKey();
  });

  $('#apiKeyClear').addEventListener('click', () => {
    if (!confirm('保存した API キーを削除しますか？')) return;
    try { localStorage.removeItem(KEY_STORAGE); } catch (e) { /* 何もしない */ }
    renderKey();
  });

  // ---------- 書類の選択 ----------
  let files = [];

  $('#scanFiles').addEventListener('change', (e) => {
    files = Array.from(e.target.files);
    $('#scanFileNames').textContent = files.length ? files.map((f) => f.name).join('、') : '';
    updateRunButton();
  });

  function updateRunButton() {
    $('#scanRunBtn').disabled = !getKey() || !files.length;
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error(file.name + ' を読み込めませんでした'));
      reader.readAsDataURL(file);
    });
  }

  async function toContentBlock(file) {
    if (file.type === 'application/pdf') {
      return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: await readAsBase64(file) } };
    }
    if (!file.type.startsWith('image/')) throw new Error(file.name + ' は画像でも PDF でもありません');
    const dataUrl = await App.resizeImage(file, IMAGE_MAX, 0.9);
    return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: dataUrl.split(',')[1] } };
  }

  // ---------- 読み取り ----------
  function setStatus(text, isError) {
    const el = $('#scanStatus');
    el.textContent = text;
    el.classList.toggle('error', !!isError);
  }

  function errorMessage(err) {
    const A = SDK.Anthropic;
    if (err instanceof A.AuthenticationError) return 'API キーが正しくありません。キーを確認して保存し直してください。';
    if (err instanceof A.PermissionDeniedError) return 'この API キーではこのモデルを使えません。Anthropic Console でキーの権限を確認してください。';
    if (err instanceof A.RateLimitError) return '利用上限に達しました。しばらく待ってからもう一度読み取ってください。';
    if (err instanceof A.BadRequestError) return '書類を送れませんでした（' + err.message + '）。ファイルが大きすぎる場合は枚数を減らしてください。';
    if (err instanceof A.APIConnectionError) return 'Anthropic の API に接続できませんでした。インターネット接続を確認してください。';
    if (err instanceof A.APIError) return 'API エラー（' + err.status + '）: ' + err.message;
    return err.message || String(err);
  }

  async function analyze() {
    const client = new SDK.Anthropic({ apiKey: getKey(), dangerouslyAllowBrowser: true });
    const blocks = [];
    for (const f of files) blocks.push(await toContentBlock(f));

    // 既存の名前を渡し、同じ作業・部品は同じ表記にそろえてもらう（間隔分析と部品リストのため）
    const contents = App.contentNames();
    const parts = App.partNames();
    const hint = [
      '添付した書類を読み取ってください。',
      contents.length ? '既に登録されているメンテナンス内容: ' + contents.join(' / ') + '\n同じ作業はこの表記に合わせてください。' : '',
      parts.length ? '既に登録されている使用部品: ' + parts.slice(0, 80).join(' / ') + '\n同じ部品はこの表記に合わせてください。' : '',
    ].filter(Boolean).join('\n\n');

    const response = await client.beta.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: SDK.jsonSchemaOutputFormat(SCHEMA) },
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [...blocks, { type: 'text', text: hint }] }],
    });

    if (response.stop_reason === 'refusal') throw new Error('この書類は読み取れませんでした。別の写真で試してください。');
    if (response.stop_reason === 'max_tokens') throw new Error('書類の量が多すぎて途中で止まりました。ページを分けて読み取ってください。');
    if (!response.parsed_output) throw new Error('読み取り結果を解釈できませんでした。もう一度試してください。');
    return response.parsed_output;
  }

  $('#scanRunBtn').addEventListener('click', async () => {
    const btn = $('#scanRunBtn');
    btn.disabled = true;
    setStatus('読み取り中です（数十秒かかることがあります）…');
    try {
      const result = await analyze();
      renderResult(result);
      setStatus(result.items.length ? `${result.items.length} 件の作業を読み取りました。` : '作業を読み取れませんでした。', !result.items.length);
    } catch (err) {
      setStatus(errorMessage(err), true);
    } finally {
      updateRunButton();
    }
  });

  // ---------- 結果の確認と登録 ----------
  function cell(input) {
    const td = document.createElement('td');
    td.append(input);
    return td;
  }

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
    values.forEach((v) => {
      const o = document.createElement('option');
      o.value = v;
      dl.append(o);
    });
  }

  function renderResult(result) {
    $('#scanDate').value = /^\d{4}-\d{2}-\d{2}$/.test(result.date) ? result.date : App.today();
    $('#scanOdometer').value = result.odometer ?? '';
    $('#scanShop').value = result.shop || '';
    fillDatalist('#scanContentList', App.contentNames());
    fillDatalist('#scanPartsList', App.partNames());

    const body = $('#scanBody');
    body.innerHTML = '';
    result.items.forEach((it) => {
      const tr = document.createElement('tr');
      const check = field('checkbox', '', { 'aria-label': '登録する' });
      check.checked = true;
      tr.append(
        cell(check),
        cell(field('text', it.content, { 'data-f': 'content', list: 'scanContentList' })),
        cell(field('text', it.parts, { 'data-f': 'parts', list: 'scanPartsList' })),
        cell(field('number', it.partsCost, { 'data-f': 'partsCost' })),
        cell(field('number', it.laborCost, { 'data-f': 'laborCost' })),
        cell(field('text', it.note, { 'data-f': 'note' })),
      );
      body.append(tr);
    });
    $('#scanAll').checked = true;
    $('#scanResult').hidden = !result.items.length;
  }

  $('#scanAll').addEventListener('change', (e) => {
    $('#scanBody').querySelectorAll('input[type="checkbox"]').forEach((c) => { c.checked = e.target.checked; });
  });

  $('#scanRegisterBtn').addEventListener('click', () => {
    const date = $('#scanDate').value;
    if (!date) {
      alert('日付を入力してください。');
      $('#scanDate').focus();
      return;
    }
    const shop = $('#scanShop').value.trim();
    const recs = [];
    for (const tr of $('#scanBody').querySelectorAll('tr')) {
      if (!tr.querySelector('input[type="checkbox"]').checked) continue;
      const get = (f) => tr.querySelector(`[data-f="${f}"]`).value.trim();
      if (!get('content')) {
        alert('メンテナンス内容が空の行があります。入力するか、チェックを外してください。');
        tr.querySelector('[data-f="content"]').focus();
        return;
      }
      recs.push({
        date,
        odometer: $('#scanOdometer').value,
        content: get('content'),
        parts: get('parts'),
        partsCost: get('partsCost'),
        laborCost: get('laborCost'),
        note: [shop, get('note')].filter(Boolean).join(' / '),
      });
    }
    if (!recs.length) {
      alert('登録する行にチェックを入れてください。');
      return;
    }
    if (!App.addRecords(recs)) return;
    $('#scanDialog').close();
    resetDialog();
  });

  function resetDialog() {
    files = [];
    $('#scanFiles').value = '';
    $('#scanFileNames').textContent = '';
    $('#scanBody').innerHTML = '';
    $('#scanResult').hidden = true;
    setStatus('');
    updateRunButton();
  }

  $('#scanOpenBtn').addEventListener('click', () => {
    renderKey();
    $('#scanDialog').showModal();
  });

  if (!SDK) {
    $('#scanOpenBtn').disabled = true;
    $('#scanOpenBtn').title = 'vendor/anthropic-sdk.min.js を読み込めませんでした';
  }
})();
