// node test.js で実行する計算ロジックの簡易テスト
const assert = require('assert');
const A = require('./js/analysis.js');

const recs = [
  { id: '1', date: '2023-01-10', odometer: '10000', content: 'エンジンオイル交換', partsCost: '3000', laborCost: '1000' },
  { id: '2', date: '2023-07-15', odometer: '15000', content: 'エンジンオイル交換', partsCost: '3200', laborCost: '' },
  { id: '3', date: '2023-03-01', odometer: '11500', content: 'タイヤ交換', partsCost: '60000', laborCost: '8000' },
  { id: '4', date: '2024-02-20', odometer: '21000', content: ' エンジンオイル交換 ', partsCost: '3500', laborCost: '1100' },
];

assert.strictEqual(A.recordTotal(recs[0]), 4000);
assert.strictEqual(A.recordTotal(recs[1]), 3200);
assert.strictEqual(A.daysBetween('2023-01-10', '2023-07-15'), 186);
assert.deepStrictEqual(A.calendarDiff('2023-01-31', '2023-03-01'), { years: 0, months: 1, days: 1 });
assert.strictEqual(A.formatPeriod('2023-07-15', '2024-02-20'), '7ヶ月5日');
assert.strictEqual(A.formatPeriod('2023-01-10', '2024-01-10'), '1年');

const oil = A.intervalsFor(recs, 'エンジンオイル交換');
assert.strictEqual(oil.count, 3);
assert.deepStrictEqual(oil.rows.map((r) => r.distance), [null, 5000, 6000]);
assert.deepStrictEqual(oil.rows.map((r) => r.days), [null, 186, 220]);
assert.strictEqual(oil.avgDistance, 5500);
assert.strictEqual(oil.totalCost, 4000 + 3200 + 4600);

assert.deepStrictEqual(A.uniqueContents(recs).sort(), ['エンジンオイル交換', 'タイヤ交換'].sort());

const byContent = A.sortRecords(recs, 'content', 'asc').map((r) => r.id);
// 同じ内容は日付順にまとまる
const oilIdx = byContent.filter((id) => id !== '3');
assert.deepStrictEqual(oilIdx, ['1', '2', '4']);
assert.deepStrictEqual(A.sortRecords(recs, 'date', 'desc').map((r) => r.id), ['4', '2', '3', '1']);

const sum = A.summarize(recs, '2024-03-20');
const s = sum.find((x) => x.content === 'エンジンオイル交換');
assert.strictEqual(s.sinceDays, 29);
assert.strictEqual(s.sinceDistance, 0);
const t = sum.find((x) => x.content === 'タイヤ交換');
assert.strictEqual(t.sinceDistance, 9500);

const withParts = [
  { date: '2023-01-10', content: 'エンジンオイル交換', parts: '10W-50 A' },
  { date: '2023-07-15', content: 'エンジンオイル交換', parts: '5W-30 B' },
  { date: '2024-02-20', content: 'エンジンオイル交換', parts: ' 10W-50 A ' },
  { date: '2023-03-01', content: 'タイヤ交換', parts: '195/65R15' },
];
assert.deepStrictEqual(A.partsFor(withParts, 'エンジンオイル交換'), ['10W-50 A', '5W-30 B']);
assert.deepStrictEqual(A.partsFor(withParts, 'タイヤ交換'), ['195/65R15']);
assert.deepStrictEqual(A.partsFor(withParts, ''), ['10W-50 A', '5W-30 B', '195/65R15']);
assert.deepStrictEqual(A.partsFor(withParts, '未登録'), []);

const r1 = { content: 'エンジンオイル交換', parts: 'ＮＧＫ プラグ BKR6E 4本', note: 'ディーラー' };
assert.strictEqual(A.matchesQuery(r1, ''), true);
assert.strictEqual(A.matchesQuery(r1, 'bkr6e'), true);           // 大文字・小文字
assert.strictEqual(A.matchesQuery(r1, 'NGK'), true);              // 全角・半角
assert.strictEqual(A.matchesQuery(r1, 'オイル ディーラー'), true);  // 複数語は AND
assert.strictEqual(A.matchesQuery(r1, 'オイル タイヤ'), false);

// Claude の返答の取り込み（説明文・コードブロック・全角数字・カンマ入り金額）
const reply = `読み取り結果です。

\`\`\`json
{
  "date": "2026/11/2",
  "odometer": "４８,２１０km",
  "shop": "オートサービス山田",
  "items": [
    { "content": "エンジンオイル交換", "parts": "0W-20 4L、15400-RTA-003", "partsCost": "6,800円", "laborCost": 1100, "note": null },
    { "content": "", "parts": "", "partsCost": null, "laborCost": null, "note": "" },
    { "content": "ワイパーゴム交換", "parts": "GR-22", "partsCost": 2400, "laborCost": null }
  ]
}
\`\`\`
ご確認ください。`;
const parsed = A.parseScanResult(reply);
assert.strictEqual(parsed.date, '2026-11-02');
assert.strictEqual(parsed.odometer, 48210);
assert.strictEqual(parsed.shop, 'オートサービス山田');
assert.strictEqual(parsed.items.length, 2);                 // 空の行は除く
assert.strictEqual(parsed.items[0].partsCost, 6800);
assert.strictEqual(parsed.items[0].note, '');
assert.strictEqual(parsed.items[1].laborCost, null);
// コードブロックなしの JSON だけでも読める
assert.strictEqual(A.parseScanResult('{"date":"","odometer":null,"shop":"","items":[{"content":"車検"}]}').items[0].content, '車検');
assert.throws(() => A.parseScanResult('読み取れませんでした'), /見つかりません/);
assert.throws(() => A.parseScanResult('```json\n{"date": "2026-11-20",}\n```'), /形式が崩れています/);

console.log('all tests passed');
