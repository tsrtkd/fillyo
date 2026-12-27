'use strict';

/**
 * 신규상담 만료 기록 선별 순수 함수
 * - DB·네트워크 접근 없음
 * - 삭제 명령 없음 (1단계: 보고 전용)
 */

/** 삭제 대상이 될 수 있는 result 허용 목록 */
const DELETABLE_RESULTS = new Set(['체험 수업 예약', '보류(고민 중)', '']);

/**
 * savedAt(ISO 문자열)에 한국시간 기준으로 정확히 3개월을 더한 Date를 반환한다.
 * 같은 날짜가 없는 달이면 그 달의 마지막 날로 맞춘다.
 * (예: 11월 30일 → 2월 28일, 윤년이면 29일)
 *
 * @param {string} savedAt - ISO 8601 날짜 문자열
 * @returns {Date|null} 만료 시각(UTC Date 객체), 파싱 실패 시 null
 */
function calcExpiryKST(savedAt) {
  if (!savedAt || typeof savedAt !== 'string') return null;

  const d = new Date(savedAt);
  if (isNaN(d.getTime())) return null;

  // 한국시간(UTC+9)으로 연·월·일·시·분·초 추출
  const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const kstMs = d.getTime() + KST_OFFSET_MS;
  const kst = new Date(kstMs);

  const year  = kst.getUTCFullYear();
  const month = kst.getUTCMonth(); // 0-based
  const day   = kst.getUTCDate();
  const hour  = kst.getUTCHours();
  const min   = kst.getUTCMinutes();
  const sec   = kst.getUTCSeconds();
  const ms    = kst.getUTCMilliseconds();

  // 3개월 뒤 연·월 계산
  let exYear  = year;
  let exMonth = month + 3; // 0-based
  if (exMonth > 11) {
    exYear  += Math.floor(exMonth / 12);
    exMonth  = exMonth % 12;
  }

  // 그 달의 마지막 날 구하기 (day 0 트릭: 다음달 0일 = 이번달 마지막 날)
  const lastDay = new Date(Date.UTC(exYear, exMonth + 1, 0)).getUTCDate();
  const exDay   = Math.min(day, lastDay);

  // 만료 시각(KST) → UTC Date 로 변환
  const expiryKstMs = Date.UTC(exYear, exMonth, exDay, hour, min, sec, ms);
  return new Date(expiryKstMs - KST_OFFSET_MS);
}

/**
 * 상담 기록 목록에서 삭제 대상·건너뜀 목록을 분류해 돌려준다.
 *
 * @param {Object} records - { [recordId]: { savedAt, f, rosterStudentId? } }
 * @param {Date}   now     - 현재 시각 (테스트 주입용)
 * @returns {{ toDelete: Array, skipped: Array }}
 *   toDelete: [{ id, savedAt, result }]
 *   skipped:  [{ id, savedAt, result, reason }]
 */
function classifyConsultRecords(records, now) {
  const toDelete = [];
  const skipped  = [];

  if (!records || typeof records !== 'object') {
    return { toDelete, skipped };
  }

  for (const [id, record] of Object.entries(records)) {
    // 기록 모양 이상 (배열 포함)
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      skipped.push({ id, savedAt: undefined, result: undefined, reason: '확인 필요: 기록 형식 오류' });
      continue;
    }

    const { savedAt, f, rosterStudentId } = record;

    // f 없음 (배열 포함)
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      skipped.push({ id, savedAt, result: undefined, reason: '확인 필요: f 필드 없음' });
      continue;
    }

    // f.result 타입 검사: 문자열·undefined·null만 허용
    if (f.result !== undefined && f.result !== null && typeof f.result !== 'string') {
      skipped.push({ id, savedAt, result: f.result, reason: '확인 필요: 알 수 없는 결과 값' });
      continue;
    }

    const result = f.result ?? '';

    // savedAt 존재·타입 검사
    if (!savedAt || typeof savedAt !== 'string') {
      skipped.push({ id, savedAt, result, reason: '확인 필요: savedAt 없음' });
      continue;
    }

    // savedAt 형식 검사: parse 후 toISOString() 왕복이 원본과 일치해야 함
    // "1", "2027-01-01", "2027-02-30T00:00:00.000Z" 등 허용되지 않는 형식을 걸러낸다
    const parsedSavedAt = new Date(savedAt);
    if (isNaN(parsedSavedAt.getTime()) || parsedSavedAt.toISOString() !== savedAt) {
      skipped.push({ id, savedAt, result, reason: '확인 필요: savedAt 형식 불일치' });
      continue;
    }

    const expiry = calcExpiryKST(savedAt);
    if (expiry === null) {
      skipped.push({ id, savedAt, result, reason: '확인 필요: savedAt 파싱 실패' });
      continue;
    }

    // 미래 savedAt
    const saved = new Date(savedAt);
    if (saved > now) {
      skipped.push({ id, savedAt, result, reason: '확인 필요: savedAt이 미래' });
      continue;
    }

    const isExpired = now > expiry; // 만료 시각을 "넘은" 것만 대상

    // 명단에 추가된 기록 → 항상 보존
    if (rosterStudentId) {
      skipped.push({ id, savedAt, result, reason: '명단 등록됨: 보존' });
      continue;
    }

    // "바로 등록"이고 rosterStudentId 없이 3개월 지난 것 → 명단 추가 확인 필요
    if (result === '바로 등록') {
      if (isExpired) {
        skipped.push({ id, savedAt, result, reason: '명단 추가 확인 필요' });
      } else {
        skipped.push({ id, savedAt, result, reason: '아직 미만료: 보존' });
      }
      continue;
    }

    // 허용 목록에 없는 result 값 → 확인 필요
    if (!DELETABLE_RESULTS.has(result)) {
      skipped.push({ id, savedAt, result, reason: '확인 필요: 알 수 없는 결과 값' });
      continue;
    }

    // 만료 미달
    if (!isExpired) {
      skipped.push({ id, savedAt, result, reason: '아직 미만료: 보존' });
      continue;
    }

    // 삭제 대상
    toDelete.push({ id, savedAt, result });
  }

  return { toDelete, skipped };
}

module.exports = { classifyConsultRecords, calcExpiryKST };
