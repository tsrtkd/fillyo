'use strict';

/**
 * test_consult_purge.js — classifyConsultRecords 단위 테스트
 * Firebase 접속 없음. 가짜 데이터만 사용.
 */

const { classifyConsultRecords, calcExpiryKST } = require('./consult_purge');

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

function run(suiteName, fn) {
  console.log(`\n[${suiteName}]`);
  fn();
}

// ── 헬퍼 ──────────────────────────────────────────────────────

/** KST 기준 날짜 문자열(ISO)을 만든다 (UTC 기준으로 저장되는 실제 savedAt 형식) */
function kstToUtcISO(year, month, day, hour = 12, min = 0, sec = 0) {
  // KST = UTC+9
  const utcMs = Date.UTC(year, month - 1, day, hour - 9, min, sec);
  return new Date(utcMs).toISOString();
}

/** 기준 날짜로부터 dayOffset 일을 더한 Date */
function daysAfter(isoStr, dayOffset) {
  const d = new Date(isoStr);
  return new Date(d.getTime() + dayOffset * 24 * 60 * 60 * 1000);
}

function makeRecord(savedAt, result = '', extra = {}) {
  return { savedAt, f: { result }, ...extra };
}

// ── 테스트 케이스 ──────────────────────────────────────────────

run('3개월 경계 테스트 (2026-09-27 저장, 기준=2026-12-27)', () => {
  // savedAt: 2026-09-27 12:00 KST → 만료: 2026-12-27 12:00 KST
  const savedAt = kstToUtcISO(2026, 9, 27, 12, 0, 0);
  const expiry  = new Date(kstToUtcISO(2026, 12, 27, 12, 0, 0));

  // 만료 1초 전 → 보존
  const justBefore = new Date(expiry.getTime() - 1000);
  const r1 = classifyConsultRecords({ rec1: makeRecord(savedAt, '보류(고민 중)') }, justBefore);
  assert(r1.toDelete.length === 0, '만료 1초 전 → 삭제대상 없음');
  assert(r1.skipped.some(s => s.reason.includes('미만료')), '만료 1초 전 → 미만료로 건너뜀');

  // 정확히 만료 시각 → 보존 (now > expiry 조건이므로 같은 시각은 보존)
  const exact = new Date(expiry.getTime());
  const r2 = classifyConsultRecords({ rec2: makeRecord(savedAt, '보류(고민 중)') }, exact);
  assert(r2.toDelete.length === 0, '정확히 만료 시각 → 삭제대상 없음(경계값 포함 보존)');

  // 만료 1초 후 → 삭제대상
  const justAfter = new Date(expiry.getTime() + 1000);
  const r3 = classifyConsultRecords({ rec3: makeRecord(savedAt, '보류(고민 중)') }, justAfter);
  assert(r3.toDelete.length === 1 && r3.toDelete[0].id === 'rec3', '만료 1초 후 → 삭제대상');
});

run('명단에 추가된 오래된 기록 → 보존', () => {
  const savedAt = kstToUtcISO(2026, 6, 1, 10, 0, 0);
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const records = { r1: makeRecord(savedAt, '바로 등록', { rosterStudentId: 'student_abc' }) };
  const { toDelete, skipped } = classifyConsultRecords(records, now);
  assert(toDelete.length === 0, '명단 추가된 기록 → 삭제대상 없음');
  assert(skipped.some(s => s.reason === '명단 등록됨: 보존'), '명단 등록됨으로 분류');
});

run('오래된 "바로 등록" (rosterStudentId 없음) → 명단 추가 확인 필요', () => {
  const savedAt = kstToUtcISO(2026, 6, 1, 10, 0, 0);
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const { toDelete, skipped } = classifyConsultRecords({ r1: makeRecord(savedAt, '바로 등록') }, now);
  assert(toDelete.length === 0, '"바로 등록" → 삭제대상 없음');
  assert(skipped.some(s => s.reason === '명단 추가 확인 필요'), '"바로 등록" → 명단 추가 확인 필요');
});

run('오래된 "체험 수업 예약" → 삭제대상', () => {
  const savedAt = kstToUtcISO(2026, 6, 1, 10, 0, 0);
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const { toDelete } = classifyConsultRecords({ r1: makeRecord(savedAt, '체험 수업 예약') }, now);
  assert(toDelete.length === 1, '"체험 수업 예약" → 삭제대상');
  assert(toDelete[0].result === '체험 수업 예약', 'result 값 확인');
});

run('오래된 "보류(고민 중)" → 삭제대상', () => {
  const savedAt = kstToUtcISO(2026, 6, 1, 10, 0, 0);
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const { toDelete } = classifyConsultRecords({ r1: makeRecord(savedAt, '보류(고민 중)') }, now);
  assert(toDelete.length === 1, '"보류(고민 중)" → 삭제대상');
});

run('오래된 result 빈값 기록 → 삭제대상', () => {
  const savedAt = kstToUtcISO(2026, 6, 1, 10, 0, 0);
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const { toDelete } = classifyConsultRecords({ r1: makeRecord(savedAt, '') }, now);
  assert(toDelete.length === 1, 'result 빈값 → 삭제대상');
});

run('savedAt 없음 / 이상한 값 / 미래 → 확인 필요', () => {
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const records = {
    noSavedAt:  { f: { result: '' } },
    badSavedAt: makeRecord('not-a-date', '보류(고민 중)'),
    futureSave: makeRecord(kstToUtcISO(2027, 3, 1, 10, 0, 0), '보류(고민 중)'),
  };
  const { toDelete, skipped } = classifyConsultRecords(records, now);
  assert(toDelete.length === 0, '이상한 savedAt → 삭제대상 없음');
  assert(skipped.some(s => s.id === 'noSavedAt' && s.reason.includes('확인 필요')), 'savedAt 없음 → 확인 필요');
  assert(skipped.some(s => s.id === 'badSavedAt' && s.reason.includes('확인 필요')), '이상한 savedAt → 확인 필요');
  assert(skipped.some(s => s.id === 'futureSave' && s.reason.includes('확인 필요')), '미래 savedAt → 확인 필요');
});

run('f 없음 → 확인 필요', () => {
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const records = {
    noF: { savedAt: kstToUtcISO(2026, 6, 1, 10, 0, 0) },
  };
  const { toDelete, skipped } = classifyConsultRecords(records, now);
  assert(toDelete.length === 0, 'f 없음 → 삭제대상 없음');
  assert(skipped.some(s => s.id === 'noF' && s.reason.includes('확인 필요')), 'f 없음 → 확인 필요');
});

run('기록이 하나도 없음', () => {
  const now = new Date();
  const { toDelete, skipped } = classifyConsultRecords({}, now);
  assert(toDelete.length === 0 && skipped.length === 0, '빈 객체 → 결과 모두 0');

  const { toDelete: td2, skipped: sk2 } = classifyConsultRecords(null, now);
  assert(td2.length === 0 && sk2.length === 0, 'null → 결과 모두 0');
});

run('11월 30일 저장 → 만료는 2월 말일', () => {
  // 2026-11-30 저장 → 만료 2027-02-28 (윤년 아닌 해) 12:00 KST
  const savedAt = kstToUtcISO(2026, 11, 30, 12, 0, 0);
  const expiry  = calcExpiryKST(savedAt);
  // 2027-02-28 12:00 KST = 2027-02-28 03:00 UTC
  const expected = new Date(Date.UTC(2027, 1, 28, 3, 0, 0));
  assert(expiry.getTime() === expected.getTime(), `11월 30일 → 2월 28일 (실제: ${expiry.toISOString()})`);

  // 만료 1초 후 → 삭제대상
  const justAfter = new Date(expiry.getTime() + 1000);
  const { toDelete } = classifyConsultRecords({ r1: makeRecord(savedAt, '보류(고민 중)') }, justAfter);
  assert(toDelete.length === 1, '11월 30일 저장 → 2월 말 이후 삭제대상');
});

run('연말을 넘기는 경우 (2026-10-31 저장 → 만료 2027-01-31)', () => {
  const savedAt = kstToUtcISO(2026, 10, 31, 15, 0, 0);
  const expiry  = calcExpiryKST(savedAt);
  // 2027-01-31 15:00 KST = 2027-01-31 06:00 UTC
  const expected = new Date(Date.UTC(2027, 0, 31, 6, 0, 0));
  assert(expiry.getTime() === expected.getTime(), `10월 31일 → 1월 31일 (실제: ${expiry.toISOString()})`);

  // 2026-12-27이면 아직 미만료
  const stillAlive = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const r1 = classifyConsultRecords({ r1: makeRecord(savedAt, '체험 수업 예약') }, stillAlive);
  assert(r1.toDelete.length === 0, '2026-12-27에는 아직 미만료');

  // 2027-02-01이면 만료
  const afterExpiry = new Date(kstToUtcISO(2027, 2, 1, 10, 0, 0));
  const r2 = classifyConsultRecords({ r1: makeRecord(savedAt, '체험 수업 예약') }, afterExpiry);
  assert(r2.toDelete.length === 1, '2027-02-01에는 만료 → 삭제대상');
});

run('KST/UTC 날짜가 다른 새벽 시간 (KST 00:30, UTC 전날 15:30)', () => {
  // 2026-09-27 00:30 KST = 2026-09-26 15:30 UTC
  // savedAt ISO: 2026-09-26T15:30:00.000Z (KST로는 9/27)
  const savedAt = kstToUtcISO(2026, 9, 27, 0, 30, 0); // KST 00:30
  const expiry  = calcExpiryKST(savedAt);
  // 만료 KST: 2026-12-27 00:30 KST = 2026-12-26 15:30 UTC
  const expected = new Date(Date.UTC(2026, 11, 26, 15, 30, 0));
  assert(expiry.getTime() === expected.getTime(), `KST 00:30 → 만료 KST 12-27 00:30 (UTC: ${expiry.toISOString()})`);

  // now = 2026-12-26 16:00 UTC (KST 12-27 01:00) → 만료 넘었음
  const afterMidnight = new Date(Date.UTC(2026, 11, 26, 16, 0, 0));
  const { toDelete } = classifyConsultRecords({ r1: makeRecord(savedAt, '보류(고민 중)') }, afterMidnight);
  assert(toDelete.length === 1, 'KST 자정 넘어 만료 → 삭제대상');

  // now = 2026-12-26 15:00 UTC (KST 12-27 00:00) → 아직 미만료 (00:00 < 00:30)
  const beforeExpiry = new Date(Date.UTC(2026, 11, 26, 15, 0, 0));
  const { toDelete: td2 } = classifyConsultRecords({ r1: makeRecord(savedAt, '보류(고민 중)') }, beforeExpiry);
  assert(td2.length === 0, 'KST 00:00 → 아직 미만료 (00:30 도달 전)');
});

run('savedAt 형식 불일치 — 허용되지 않는 형식', () => {
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const records = {
    just1:    makeRecord('1',                        '보류(고민 중)'),
    dateOnly: makeRecord('2027-01-01',               '보류(고민 중)'),
    feb30:    makeRecord('2027-02-30T00:00:00.000Z', '보류(고민 중)'),
    abc5:     makeRecord('abc 5',                    '보류(고민 중)'),
  };
  const { toDelete, skipped } = classifyConsultRecords(records, now);
  assert(toDelete.length === 0, '형식 불일치 savedAt → 삭제대상 없음');
  assert(skipped.some(s => s.id === 'just1'    && s.reason.includes('확인 필요')), '"1" → 확인 필요');
  assert(skipped.some(s => s.id === 'dateOnly' && s.reason.includes('확인 필요')), '"2027-01-01" → 확인 필요');
  assert(skipped.some(s => s.id === 'feb30'    && s.reason.includes('확인 필요')), '"2027-02-30T00:00:00.000Z" → 확인 필요');
  assert(skipped.some(s => s.id === 'abc5'     && s.reason.includes('확인 필요')), '"abc 5" → 확인 필요');
});

run('알 수 없는 result 값 → 확인 필요', () => {
  const savedAt = kstToUtcISO(2026, 6, 1, 10, 0, 0);
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const records = {
    registered:    makeRecord(savedAt, '등록 완료'),
    spaceTrailing: makeRecord(savedAt, '바로 등록 '),
    numResult:     { savedAt, f: { result: 42 } },
  };
  const { toDelete, skipped } = classifyConsultRecords(records, now);
  assert(toDelete.length === 0, '알 수 없는 result → 삭제대상 없음');
  assert(skipped.some(s => s.id === 'registered'    && s.reason.includes('확인 필요')), '"등록 완료" → 확인 필요');
  assert(skipped.some(s => s.id === 'spaceTrailing' && s.reason.includes('확인 필요')), '"바로 등록 " (공백) → 확인 필요');
  assert(skipped.some(s => s.id === 'numResult'     && s.reason.includes('확인 필요')), '숫자 result → 확인 필요');
});

run('기록 또는 f가 배열이면 확인 필요', () => {
  const now = new Date(kstToUtcISO(2026, 12, 27, 10, 0, 0));
  const records = {
    recordIsArray: ['some', 'array'],
    fIsArray:      { savedAt: kstToUtcISO(2026, 6, 1, 10, 0, 0), f: ['a', 'b'] },
  };
  const { toDelete, skipped } = classifyConsultRecords(records, now);
  assert(toDelete.length === 0, '배열 기록/f → 삭제대상 없음');
  assert(skipped.some(s => s.id === 'recordIsArray' && s.reason.includes('확인 필요')), '기록이 배열 → 확인 필요');
  assert(skipped.some(s => s.id === 'fIsArray'      && s.reason.includes('확인 필요')), 'f가 배열 → 확인 필요');
});

// ── 최종 결과 ──────────────────────────────────────────────────
console.log(`\n${'─'.repeat(50)}`);
console.log(`결과: ${passed}개 통과 / ${failed}개 실패`);
if (failed > 0) {
  console.error('일부 테스트 실패!');
  process.exit(1);
} else {
  console.log('모든 테스트 통과');
}
