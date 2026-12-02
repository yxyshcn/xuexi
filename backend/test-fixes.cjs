const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xuexi-test-'));
const dbFile = path.join(tmpDir, 'test-xuexi.json');
process.env.XUEXI_DB_FILE = dbFile;
process.env.JWT_SECRET = 'test-secret-only-for-regression';
process.env.HOST = '127.0.0.1';

const { loadData, saveData, db, getLocalDate } = require('./database');
const jwt = require('jsonwebtoken');
const { app } = require('./server');

function req(port, method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      }
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, json, text: buf });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

(async () => {
  // 1. 时区日期测试：UTC 2026-10-18 23:30 对应北京时间 2026-10-19 07:30
  const shDate = getLocalDate(new Date('2026-10-18T23:30:00.000Z'));
  assert.equal(shDate, '2026-10-19', 'Asia/Shanghai date should be 2026-10-19');

  // 初始化测试数据
  const d = loadData();
  const parent = d.users.find(u => u.role === 'parent');
  const student1 = d.users.find(u => u.role === 'student');
  const student2 = { id: 99, username: 'stu2', password_hash: 'x', role: 'student', display_name: '测试2' };
  d.users.push(student2);
  d.checkins.push(
    { id: 1, student_id: student1.id, task_id: 1, date: '2026-12-01', is_completed: 1, quality: null },
    { id: 2, student_id: student1.id, task_id: 2, date: '2026-12-01', is_completed: 1, quality: null }
  );
  d.mistakes.push({ id: 101, student_id: student2.id, subject: '数学', topic: '口算', description: '1+1=3', is_corrected: 0 });
  d.outfits = [
    { id: 10, name: '帽子A', category: 'hat', price: 5, z_index: 5, image_url: '/xuexi/uploads/hat.png' },
    { id: 11, name: '上衣A', category: 'top', price: 5, z_index: 3, image_url: '/xuexi/uploads/top.png' }
  ];
  d.student_outfits = [{ id: 1, student_id: student1.id, outfit_id: 10, purchased_at: new Date().toISOString() }];
  saveData();

  // 确认原子写无 .tmp 残留
  const tmpLeftovers = fs.readdirSync(tmpDir).filter(f => f.endsWith('.tmp'));
  assert.equal(tmpLeftovers.length, 0, 'Atomic write must not leave .tmp files');

  const parentToken = jwt.sign({ id: parent.id, username: parent.username, role: 'parent' }, process.env.JWT_SECRET);
  const stu1Token = jwt.sign({ id: student1.id, username: student1.username, role: 'student' }, process.env.JWT_SECRET);

  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    // 2. 错题越权校验
    const rPatchOther = await req(port, 'PATCH', '/api/mistakes/101', { is_corrected: 1 }, stu1Token);
    assert.equal(rPatchOther.status, 403, 'Student cannot patch another student mistake');
    const rDelOther = await req(port, 'DELETE', '/api/mistakes/101', null, stu1Token);
    assert.equal(rDelOther.status, 403, 'Student cannot delete another student mistake');
    const rNotFound = await req(port, 'DELETE', '/api/mistakes/9999', null, parentToken);
    assert.equal(rNotFound.status, 404, 'Missing mistake should return 404');

    // 3. 评分校验：拒绝重复任务 & 非法分值
    const rDup = await req(port, 'POST', '/api/checkins/quality', {
      date: '2026-12-01', student_id: student1.id,
      scores: [{ task_id: 1, quality: 2 }, { task_id: 1, quality: 2 }]
    }, parentToken);
    assert.equal(rDup.status, 400, 'Duplicate task_id must be rejected');

    const rInvalid = await req(port, 'POST', '/api/checkins/quality', {
      date: '2026-12-01', student_id: student1.id,
      scores: [{ task_id: 1, quality: 'abc' }]
    }, parentToken);
    assert.equal(rInvalid.status, 400, 'Non-integer quality must be rejected');

    // 4. 增量评分重算一致性：先给任务1打2分，再单独给任务2打1分，日总分应为3分（2项）
    const rScore1 = await req(port, 'POST', '/api/checkins/quality', {
      date: '2026-12-01', student_id: student1.id,
      scores: [{ task_id: 1, quality: 2 }]
    }, parentToken);
    assert.equal(rScore1.status, 200);
    assert.equal(rScore1.json.daily_total, 2);

    const rScore2 = await req(port, 'POST', '/api/checkins/quality', {
      date: '2026-12-01', student_id: student1.id,
      scores: [{ task_id: 2, quality: 1 }]
    }, parentToken);
    assert.equal(rScore2.status, 200);
    assert.equal(rScore2.json.daily_total, 3, 'Partial update must recalculate daily total across all scored tasks');
    assert.equal(rScore2.json.scores.length, 2);

    // 5. 换装校验：部位不匹配 & 未拥有
    const rWrongSlot = await req(port, 'PUT', '/api/students/outfit', { top: 10 }, stu1Token);
    assert.equal(rWrongSlot.status, 400, 'Hat cannot be equipped in top slot');
    const rUnowned = await req(port, 'PUT', '/api/students/outfit', { top: 11 }, stu1Token);
    assert.equal(rUnowned.status, 400, 'Unowned outfit must be rejected');
    const rValidOutfit = await req(port, 'PUT', '/api/students/outfit', { hat: 10 }, stu1Token);
    assert.equal(rValidOutfit.status, 200);

    // 6. 前端静态断言
    const idxHtml = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'index.html'), 'utf-8');
    const stuHtml = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'student.html'), 'utf-8');
    assert.ok(!idxHtml.includes('fonts.googleapis.com'), 'index.html must not load Google Fonts');
    assert.ok(!stuHtml.includes('fonts.googleapis.com'), 'student.html must not load Google Fonts');
    assert.ok(!idxHtml.includes('cdn.jsdelivr.net'), 'index.html must not load jsDelivr');
    assert.ok(idxHtml.includes('/xuexi/vendor/Sortable.min.js'), 'index.html must use local Sortable.min.js');
    assert.ok(!stuHtml.includes("toISOString().split('T')[0]"), 'student.html must not use UTC date');
    assert.ok(stuHtml.includes('VALID_OUTFIT_SLOTS'), 'student.html must validate outfit slots');
    assert.ok(stuHtml.includes('escapeHtml('), 'student.html must escape AI output');
    assert.ok(stuHtml.includes('compressImageIfNeeded'), 'student.html must compress large images');

    console.log('✅ ALL REGRESSION TESTS PASSED!');
  } finally {
    server.close();
  }
})();
