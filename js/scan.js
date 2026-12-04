// 整備明細書などの写真を Claude アプリで読み取ってもらい、その返答を貼り付けて確認してから履歴に登録する
(function () {
  'use strict';

  const App = window.MaintenanceApp;
  const A = window.Analysis;
  const $ = (sel) => document.querySelector(sel);

  const RULES = `添付した自動車の整備明細書・請求書・領収書・整備記録簿を読み取り、メンテナンス記録に登録するデータに整理してください。

## 整理のしかた
- 作業（メンテナンス内容）ごとに items を 1 件作ります。部品の行と、その作業の工賃・技術料の行は同じ作業にまとめます。どの作業の部品か分からない行は、最も関係の深い作業に含めます。
- 消費税・諸費用・値引きは作業として立てず、金額にも足しません。金額は書類に書かれた数字をそのまま使い、計算で作らないでください。読めない金額は null にします。
- parts（使用部品）には、書類にある品名・規格（オイルの粘度、タイヤサイズなど）・品番・数量を「、」区切りで残します。部品を後から検索するので、品番は省略しないでください。部品がなければ空文字にします。
- 車検・点検のように多数の作業がまとめて請求されている場合も、明細があれば作業ごとに分けます。
- 書類に書かれていないことは推測で埋めず、空文字または null にします。
- date は作業日（入庫日・納車日・請求日の順に優先）を YYYY-MM-DD で、odometer は走行距離（km）の整数で書きます。

## 出力形式
説明は付けず、次の形の JSON だけを 1 つのコードブロックで出力してください。

\`\`\`json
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
\`\`\`
（上は形の説明です。値は書類から読み取ったものに置き換えてください）`;

  // 登録済みの名前を添えて、同じ作業・部品は同じ表記にそろえてもらう（間隔分析と部品リストのため）
  function buildPrompt() {
    const contents = App.contentNames();
    const parts = App.partNames().slice(0, 80);
    const extra = [];
    if (contents.length) extra.push('## 登録済みのメンテナンス内容\n同じ作業はこの表記に合わせてください。\n' + contents.map((c) => '- ' + c).join('\n'));
    if (parts.length) extra.push('## 登録済みの使用部品\n同じ部品はこの表記に合わせてください。\n' + parts.map((p) => '- ' + p).join('\n'));
    return [RULES].concat(extra).join('\n\n');
  }

  // ---------- 1. 指示文をコピー ----------
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // file:// で開いた場合など、Clipboard API が使えないときは選択してコピーする
      const ta = $('#promptText');
      ta.closest('details').open = true;
      ta.focus();
      ta.select();
      try { return document.execCommand('copy'); } catch (e2) { return false; }
    }
  }

  $('#promptCopyBtn').addEventListener('click', async () => {
    const text = buildPrompt();
    $('#promptText').value = text;
    const ok = await copyText(text);
    $('#promptCopyStatus').textContent = ok
      ? 'コピーしました。Claude アプリに貼り付けてください。'
      : 'コピーできませんでした。下の指示文を選択してコピーしてください。';
    if (!ok) $('#promptText').closest('details').open = true;
  });

  // ---------- 3. 返答を貼り付けて取り込む ----------
  function setStatus(text, isError) {
    const el = $('#scanStatus');
    el.textContent = text;
    el.classList.toggle('error', !!isError);
  }

  $('#pasteImportBtn').addEventListener('click', () => {
    const text = $('#pasteText').value;
    if (!text.trim()) {
      setStatus('Claude の返答を貼り付けてください。', true);
      $('#pasteText').focus();
      return;
    }
    let result;
    try {
      result = A.parseScanResult(text);
    } catch (err) {
      setStatus(err.message, true);
      $('#scanResult').hidden = true;
      return;
    }
    renderResult(result);
    if (result.items.length) setStatus(`${result.items.length} 件の作業を取り込みました。下で確認してください。`);
    else setStatus('作業が 1 件も見つかりませんでした。Claude の返答を確認してください。', true);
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
    $('#scanDate').value = result.date || App.today();
    $('#scanOdometer').value = result.odometer ?? '';
    $('#scanShop').value = result.shop;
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
    if (result.items.length) $('#scanResult').scrollIntoView({ block: 'start', behavior: 'smooth' });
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
    $('#pasteText').value = '';
    $('#scanBody').innerHTML = '';
    $('#scanResult').hidden = true;
    $('#promptCopyStatus').textContent = '';
    setStatus('');
  }

  $('#scanOpenBtn').addEventListener('click', () => {
    $('#promptText').value = buildPrompt();
    $('#scanDialog').showModal();
  });
})();
