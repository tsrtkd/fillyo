'use strict';

const { onRequest, onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const admin   = require('firebase-admin');
const axios   = require('axios');
const cors    = require('cors')({ origin: true });
const PortOne = require('@portone/server-sdk');

admin.initializeApp();
const db = admin.database();

const PORTONE_BASE = 'https://api.portone.io';

// ⚠️⚠️⚠️ 매우 중요 - 테스트 작성 규칙 ⚠️⚠️⚠️
// 이 파일의 함수를 테스트할 땐 반드시 위에 정의된 실제 함수(exports.xxx)를
// 그대로 import해서 호출할 것.
// 절대로 별도의 스크립트에서 axios로 PortOne API를 직접 재구현하거나,
// Firebase Admin SDK로 DB를 직접 조작해서 "비슷하게" 테스트하지 말 것.
// 그렇게 하면 아래 안전장치(assertNotProtectedForTest)를 우회하게 되어
// 실제 고객 데이터가 위험해짐. (2026-07-06 사고 참고)

const PROTECTED_ACADEMY_IDS = ['ac_mq2avp88kwmd', 'ac_mqeizbqcgyxo'];
// 태사랑태권도, 오류교회 - 실제 가입 고객. 테스트 절대 금지.

function assertNotProtectedForTest(academyId, context) {
  if (PROTECTED_ACADEMY_IDS.includes(academyId)) {
    throw new Error(
      `[안전장치] ${academyId}는 보호된 실제 고객 학원입니다. ` +
      `${context} 작업이 여기서 강제 차단되었습니다. ` +
      `테스트가 필요하면 반드시 test_로 시작하는 새 academyId를 만들어서 하세요.`
    );
  }
}

function apiSecret() {
  return process.env.PORTONE_API_SECRET;
}

// ── 단일 요금제 가격 ──────────────────────────────────────────────
// 애드온 개념 폐지. FILLYO 전체 이용 단일 플랜.
const PLAN_REGULAR_PRICE = 19900;
const PLAN_OPEN_PRICE    = 9900;   // 오픈기념가 (선착순 50개 도장, 평생 고정)

// 기존 ADDON_PRICE_TABLE: 구 애드온 참조 코드(cancelAddon 등)가 읽을 수 있도록 유지
const ADDON_PRICE_TABLE = {
  report: { regularAmount: 19800, name: 'AI성장리포트 (줄넘기·승급심사 포함)' },
};

// ── 오픈기념가 선착순 설정 ──────────────────────────────────────────
const EARLYBIRD_LIMIT = 50;
// 슬롯 카운트에서 제외할 테스트·관리자 계정 이메일 (슬롯을 차지하지 않음)
const EARLYBIRD_EXCLUDED_EMAILS = new Set([
  'test-free@fillyo.kr',
  'tsr@fillyo.kr',
  'test@fillyo.kr',
  'audtls2g@naver.com',
  'audtls2g@gmail.com',
  'tsrtkd@naver.com',
  'testfillyo@fillyo.kr',
]);

// openPriceSlots 기반 가격 결정
// - 이미 슬롯이 있으면 9,900
// - 슬롯 수 < 50 이면 슬롯 기록 후 9,900
// - 슬롯 수 >= 50 이면 19,900
// excluded 이메일은 슬롯을 차지하지 않되 항상 오픈가 적용
async function resolveSubscriptionPrice(academyId, userEmail) {
  const isExcluded = EARLYBIRD_EXCLUDED_EMAILS.has(userEmail || '');
  const slotSnap = await db.ref(`openPriceSlots/${academyId}`).get();
  if (slotSnap.exists()) return { price: PLAN_OPEN_PRICE, slotCreated: false };
  if (isExcluded) return { price: PLAN_OPEN_PRICE, slotCreated: false };
  const allSlotsSnap = await db.ref('openPriceSlots').get();
  const slotCount = allSlotsSnap.exists() ? Object.keys(allSlotsSnap.val()).length : 0;
  if (slotCount < EARLYBIRD_LIMIT) {
    await db.ref(`openPriceSlots/${academyId}`).set({ academyId, recordedAt: Date.now() });
    return { price: PLAN_OPEN_PRICE, slotCreated: true };
  }
  return { price: PLAN_REGULAR_PRICE, slotCreated: false };
}

// openPriceSlots 수 집계 (excluded 이메일 소유 academyId는 슬롯이 없으므로 단순 count)
async function countOpenSlots() {
  const snap = await db.ref('openPriceSlots').get();
  return snap.exists() ? Object.keys(snap.val()).length : 0;
}

// 다음 달 동일 일자 계산 (월말 보정 포함)
function nextMonthSameDay(from = new Date()) {
  const d   = new Date(from);
  const day = d.getDate();
  d.setMonth(d.getMonth() + 1);
  // 1월 31일 → 2월 28/29일처럼 월 오버플로 발생 시 해당 달 마지막 날로 보정
  if (d.getDate() !== day) d.setDate(0);
  return d;
}

// PortOne paymentId 생성 (최대 32자 제한)
// 형식: {prefix}_{timestamp_base36}_{random4} — academyId 미포함
function makePaymentId(prefix) {
  const ts  = Date.now().toString(36);
  const rnd = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  const id  = `${prefix}_${ts}_${rnd}`;
  if (id.length > 32) throw new Error(`paymentId 길이 초과: ${id.length}자 (최대 32) prefix=${prefix}`);
  return id;
}

// ──────────────────────────────────────────────────────────────────
// getEarlybirdStatus  (공개 엔드포인트 — 인증 불필요)
// 얼리버드 선착순 50개 도장 마감 여부를 클라이언트에 전달
// ──────────────────────────────────────────────────────────────────
exports.getEarlybirdStatus = onRequest(
  { region: 'asia-northeast3', timeoutSeconds: 15 },
  async (req, res) => {
    cors(req, res, async () => {
      try {
        const count     = await countOpenSlots();
        const available = count < EARLYBIRD_LIMIT;
        const slotsLeft = Math.max(0, EARLYBIRD_LIMIT - count);
        return res.status(200).json({
          available,
          slotsLeft,
          openPrice:    PLAN_OPEN_PRICE,
          regularPrice: PLAN_REGULAR_PRICE,
        });
      } catch (e) {
        console.error('[getEarlybirdStatus] 오류:', e.message);
        return res.status(500).json({ error: e.message });
      }
    });
  },
);

// ──────────────────────────────────────────────────────────────────
// scheduleNextPayment
// 클라이언트가 빌키 발급 직후 호출 → 즉시 첫 회차 결제 실행
// 결제 성공 후 portoneWebhook이 paidCount 갱신 + 다음 달 자동 재예약 처리
// ──────────────────────────────────────────────────────────────────
exports.scheduleNextPayment = onRequest(
  { region: 'asia-northeast3', timeoutSeconds: 30 },
  (req, res) => {
    cors(req, res, async () => {
      if (req.method === 'OPTIONS') return res.status(204).send('');
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

      // Firebase ID 토큰 검증 + uid 추출
      const authHeader = req.headers.authorization || '';
      if (!authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      let uid;
      try {
        const decoded = await admin.auth().verifyIdToken(authHeader.slice(7));
        uid = decoded.uid;
      } catch {
        return res.status(401).json({ error: 'Invalid token' });
      }

      const { billingKey, academyId } = req.body;
      if (!billingKey || !academyId) {
        return res.status(400).json({ error: 'billingKey, academyId 필수' });
      }
      assertNotProtectedForTest(academyId, 'scheduleNextPayment');

      // 소유권 확인: 토큰 uid가 해당 academyId의 소유자인지 검증
      const ownerSnap = await db.ref(`users/${uid}/academyId`).get();
      if (!ownerSnap.exists() || ownerSnap.val() !== academyId) {
        return res.status(403).json({ error: '본인 학원의 결제만 처리할 수 있습니다' });
      }

      // 서버에서 금액 결정 (클라이언트 amount/orderName 무시)
      const userEmail = (await db.ref(`users/${uid}/email`).get()).val() || '';
      const { price, slotCreated } = await resolveSubscriptionPrice(academyId, userEmail);
      const serverOrderName = `FILLYO 정기구독 (월 ₩${price.toLocaleString()})`;

      const now = Date.now();
      const paymentId = makePaymentId('sub');

      try {
        // ── 1. 빌링 초기화 ──
        // billingKey는 재구독 시에도 항상 갱신. 단일 요금제 전환 후 plan:'all' 기록.
        await db.ref(`academies/${academyId}/billing`).update({
          billingKey,
          paymentFailed: false,
          plan:          'all',
          monthlyAmount: price,
          regularAmount: price, // 약정 없음 → 위약금 0
          paidCount:     0,
          status:        'active',
          refundedAt:    null,
        });

        // ── 2. 주문 정보 선저장 (웹훅이 paymentOrders를 참조해 처리하므로 결제 전에 저장) ──
        await db.ref(`paymentOrders/${paymentId}`).set({
          academyId,
          amount:    price,
          orderName: serverOrderName,
          billingKey,
          createdAt: now,
        });

        // ── 3. 즉시 결제 실행 ──
        const payRes = await axios.post(
          `${PORTONE_BASE}/payments/${paymentId}/billing-key`,
          {
            billingKey,
            orderName: serverOrderName,
            customer: { id: academyId },
            amount:   { total: price },
            currency: 'KRW',
          },
          { headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' } },
        );

        console.log('[scheduleNextPayment] 즉시결제 응답:', JSON.stringify(payRes.data));

        // PortOne V2 billing-key 응답에 status 필드가 없는 경우가 있으므로
        // 단건조회(GET)로 실제 결제 상태를 확인 (가장 정확)
        let verifiedStatus;
        try {
          const { data: verifiedPayment } = await axios.get(
            `${PORTONE_BASE}/payments/${paymentId}`,
            { headers: { Authorization: `PortOne ${apiSecret()}` } },
          );
          verifiedStatus = verifiedPayment.status;
          console.log('[scheduleNextPayment] 단건조회 status:', verifiedStatus);
        } catch (verifyErr) {
          // 단건조회 실패 시 billing-key 응답의 paidAt 존재·failedAt 없음으로 폴백
          const fallbackData = payRes.data?.payment ?? payRes.data;
          verifiedStatus = (fallbackData?.paidAt && !fallbackData?.failedAt) ? 'PAID' : 'UNKNOWN';
          console.warn('[scheduleNextPayment] 단건조회 실패, 폴백 판정:', verifiedStatus, verifyErr.message);
        }

        if (verifiedStatus !== 'PAID') {
          console.error('[scheduleNextPayment] 결제 실패 — verifiedStatus:', verifiedStatus, JSON.stringify(payRes.data));
          if (slotCreated) await db.ref(`openPriceSlots/${academyId}`).remove().catch(() => {});
          return res.status(402).json({ error: '결제 실패', status: verifiedStatus, portoneData: payRes.data });
        }

        // 결제 성공 — users/{uid} pro 전환 (서버에서만 처리, 브라우저 직접 쓰기 불가)
        await db.ref(`users/${uid}`).update({
          planType:     'pro',
          billingCycle: 'monthly',
          billingKey,
          planExpiry:   null,
        });

        // paidCount 갱신·다음 달 예약은 portoneWebhook이 자동 처리
        return res.status(200).json({ ok: true, paymentId, amount: price });
      } catch (e) {
        console.error('[scheduleNextPayment] 오류:', e.response?.data ?? e.message);
        if (slotCreated) await db.ref(`openPriceSlots/${academyId}`).remove().catch(() => {});
        return res.status(500).json({ error: '결제 실패', details: e.response?.data });
      }
    });
  },
);

// ──────────────────────────────────────────────────────────────────
// portoneWebhook
// PortOne 서버가 결제 시도 결과를 POST로 전송하는 엔드포인트
// paymentId가 'addon_' 로 시작하면 애드온 결제 경로로 분기
// ──────────────────────────────────────────────────────────────────
exports.portoneWebhook = onRequest(
  { region: 'asia-northeast3', timeoutSeconds: 30 },
  async (req, res) => {
    if (req.method !== 'POST') return res.status(200).send('ok');

    // PortOne 웹훅 시그니처 검증
    try {
      await PortOne.Webhook.verify(
        process.env.PORTONE_WEBHOOK_SECRET,
        req.rawBody.toString('utf-8'),
        req.headers,
      );
    } catch (e) {
      console.error('[portoneWebhook] 시그니처 검증 실패:', e.message);
      return res.status(400).json({ error: '웹훅 시그니처 검증 실패' });
    }

    // PortOne V2 웹훅 바디에서 paymentId 추출
    const body      = req.body || {};
    const paymentId = body?.data?.paymentId ?? body?.paymentId ?? body?.payment_id;

    if (!paymentId) {
      console.warn('[portoneWebhook] paymentId 없음:', JSON.stringify(body));
      return res.status(200).send('ok');
    }

    try {
      // ① PortOne 단건 조회로 실제 결제 상태 확인 (위변조 방지)
      const { data: payment } = await axios.get(
        `${PORTONE_BASE}/payments/${paymentId}`,
        { headers: { Authorization: `PortOne ${apiSecret()}` } },
      );
      const status = payment.status; // 'PAID' | 'FAILED' | 'CANCELLED' | ...

      // ② Firebase에서 주문 정보 조회
      const orderSnap = await db.ref(`paymentOrders/${paymentId}`).get();
      if (!orderSnap.exists()) {
        console.warn('[portoneWebhook] 주문 정보 없음:', paymentId);
        return res.status(200).send('ok');
      }
      const order = orderSnap.val();
      const { academyId, amount, orderName, billingKey } = order;
      const now = Date.now();

      // ── aiPoints 결제 분기 (포인트 충전) — 구독 처리와 완전 분리 ──────────
      const isAiPoints = order.type === 'aiPoints' || paymentId.startsWith('aip_');
      if (isAiPoints) {
        if (status === 'PAID') {
          await _creditPointLot(paymentId, order, payment); // payment = PortOne 단건조회 결과
        } else if (status === 'CANCELLED') {
          // 포인트 회수는 관리자가 직접(revokePointLot). 여기선 주문 기록만 남김.
          await db.ref(`paymentOrders/${paymentId}`).update({ status: 'cancelled', cancelledAt: now });
        }
        return res.status(200).send('ok');
      }

      // ── 애드온 결제 분기 (paymentId 접두사 또는 order.type으로 판별) ──────
      const isAddon = order.type === 'addon' || paymentId.startsWith('addon_');

      if (isAddon) {
        // ────────────────────────────────────────────────────────────
        //  애드온 결제 처리 경로
        // ────────────────────────────────────────────────────────────
        const { addonKey, billingType } = order;

        if (status === 'PAID') {
          // 결제 이력 저장
          await db.ref(`academies/${academyId}/payments/${paymentId}`).set({
            paymentId,
            type:      'addon',
            addonKey,
            status,
            amount:    payment.amount?.total ?? amount,
            orderName,
            paidAt:    now,
          });

          // paidCount 갱신
          const addonSnap  = await db.ref(`academies/${academyId}/addons/${addonKey}`).get();
          const addonData  = addonSnap.val() || {};
          const newPaidCount = (addonData.paidCount || 0) + 1;

          // 다음 달 재예약: contract 타입이고 12회 미만인 경우만
          let nextPaymentId = null;
          let nextScheduleId = null;
          let nextTime = null;

          if (billingType === 'contract' && newPaidCount < 12) {
            nextPaymentId = makePaymentId('addon');
            nextTime = nextMonthSameDay();
            try {
              const reschedResp = await axios.post(
                `${PORTONE_BASE}/payments/${nextPaymentId}/schedule`,
                {
                  payment: {
                    billingKey,
                    orderName,
                    customer: { id: academyId },
                    amount:   { total: amount },
                    currency: 'KRW',
                  },
                  timeToPay: nextTime.toISOString(),
                },
                { headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' } },
              );
              nextScheduleId = reschedResp.data?.scheduleId
                ?? reschedResp.data?.schedule?.id
                ?? reschedResp.data?.schedule?.scheduleId
                ?? null;

              await db.ref(`paymentOrders/${nextPaymentId}`).set({
                type: 'addon',
                academyId,
                addonKey,
                billingType,
                amount,
                orderName,
                billingKey,
                scheduledAt: now,
              });
            } catch (e) {
              console.error('[portoneWebhook][addon] 재예약 실패:', e.response?.data ?? e.message);
            }
          }

          // addon 상태 갱신
          const addonUpdate = {
            paidCount:          newPaidCount,
            lastPaidAt:         now,
            currentPaymentId:   nextPaymentId,
            currentScheduleId:  nextScheduleId,
          };
          if (newPaidCount >= 12) addonUpdate.status = 'completed';
          await db.ref(`academies/${academyId}/addons/${addonKey}`).update(addonUpdate);

        } else if (status === 'CANCELLED') {
          // 애드온 취소/환불: 이력 저장 + 애드온 상태 cancelled
          await db.ref(`academies/${academyId}/payments/${paymentId}`).set({
            paymentId,
            type:        'addon',
            addonKey,
            status,
            amount:      payment.amount?.total ?? amount,
            orderName,
            cancelledAt: now,
          });
          await db.ref(`academies/${academyId}/addons/${addonKey}`).update({
            status:      'cancelled',
            cancelledAt: now,
          });

        } else {
          // 애드온 결제 실패: 이력 저장 + 실패 플래그
          await db.ref(`academies/${academyId}/payments/${paymentId}`).set({
            paymentId,
            type:       'addon',
            addonKey,
            status,
            amount:     payment.amount?.total ?? amount,
            orderName,
            failReason: payment.failReason || '결제 실패',
            failedAt:   now,
          });
          await db.ref(`academies/${academyId}/addons/${addonKey}`).update({
            lastFailedAt:   now,
            lastFailReason: payment.failReason || '결제 실패',
          });
        }

      } else {
        // ────────────────────────────────────────────────────────────
        //  업무일지(기본 구독) 결제 처리 경로 — 기존 로직 완전 유지
        // ────────────────────────────────────────────────────────────
        if (status === 'PAID') {
          // ③-성공: 결제 이력 저장 + 다음 달 재예약
          await db.ref(`academies/${academyId}/payments/${paymentId}`).set({
            paymentId,
            status,
            amount:    payment.amount?.total ?? amount,
            orderName,
            paidAt:    now,
          });

          // paidCount 갱신 (+1): 중도해지 위약금 계산용 누적 결제 횟수
          // 위약금 = (regularAmount - monthlyAmount) × paidCount (애드온 pendingCharge와 동일 공식)
          const billingSnap  = await db.ref(`academies/${academyId}/billing`).get();
          const billingData  = billingSnap.val() || {};
          const newPaidCount = (billingData.paidCount || 0) + 1;

          await db.ref(`academies/${academyId}/billing`).update({
            paymentFailed: false,
            lastPaidAt:    now,
            paidCount:     newPaidCount,
            refundedAt:    null,
          });

          // 다음 달 자동 재예약
          const nextId   = makePaymentId('sub');
          const nextTime = nextMonthSameDay();
          await axios.post(
            `${PORTONE_BASE}/payments/${nextId}/schedule`,
            {
              payment: {
                billingKey,
                orderName,
                customer: { id: academyId },
                amount:   { total: amount },
                currency: 'KRW',
              },
              timeToPay: nextTime.toISOString(),
            },
            { headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' } },
          );
          await db.ref(`academies/${academyId}/billing`).update({
            nextPaymentAt:          nextTime.getTime(),
            lastScheduledPaymentId: nextId,
          });
          await db.ref(`paymentOrders/${nextId}`).set({
            academyId, amount, orderName, billingKey,
            scheduledAt: now,
          });

        } else if (status === 'CANCELLED') {
          // ③-취소/환불: 이력 저장 + 포트원 예약·빌링키 삭제 + users planType → 'free'
          await db.ref(`academies/${academyId}/payments/${paymentId}`).set({
            paymentId,
            status,
            amount:      payment.amount?.total ?? amount,
            orderName,
            cancelledAt: now,
          });

          // 포트원 결제 예약 전체 취소 (billingKey 기준)
          if (billingKey) {
            try {
              await axios.delete(
                `${PORTONE_BASE}/payment-schedules`,
                {
                  headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' },
                  data: { billingKey },
                },
              );
              console.log(`[portoneWebhook] CANCELLED: 결제 예약 취소 완료 billingKey=${billingKey}`);
            } catch (e) {
              console.error('[portoneWebhook] CANCELLED: 결제 예약 취소 실패:', e.response?.data ?? e.message);
            }

            // 포트원 빌링키 삭제
            try {
              await axios.delete(
                `${PORTONE_BASE}/billing-keys/${billingKey}`,
                { headers: { Authorization: `PortOne ${apiSecret()}` } },
              );
              console.log(`[portoneWebhook] CANCELLED: 빌링키 삭제 완료`);
            } catch (e) {
              console.error('[portoneWebhook] CANCELLED: 빌링키 삭제 실패:', e.response?.data ?? e.message);
            }
          }

          // uid 조회: users 전체를 읽어 academyId 필드로 메모리 필터 (색인 불필요)
          try {
            let uid = null;
            const allUsersSnap = await db.ref('users').get();
            if (allUsersSnap.exists()) {
              const entry = Object.entries(allUsersSnap.val()).find(([, u]) => u.academyId === academyId);
              if (entry) uid = entry[0];
            }
            if (uid) {
              await db.ref(`users/${uid}`).update({ planType: 'free', planExpiry: null, cancelledAt: now });
              console.log(`[portoneWebhook] CANCELLED: uid=${uid} planType → free`);
            } else {
              console.warn('[portoneWebhook] CANCELLED: academyId로 uid 조회 실패:', academyId);
            }
          } catch (e) {
            console.error('[portoneWebhook] CANCELLED: users 업데이트 실패:', e.message);
          }

          try {
            await db.ref(`academies/${academyId}/billing`).update({
              paymentFailed: false,
              cancelledAt:   now,
              refundedAt:    now,
              status:        'cancelled',
              billingKey:    null,
              nextPaymentAt: null,
            });
          } catch (e) {
            console.error('[portoneWebhook] CANCELLED: billing 업데이트 실패:', e.message);
          }

        } else {
          // ③-실패: 실패 이력 저장 + 실패 플래그
          await db.ref(`academies/${academyId}/payments/${paymentId}`).set({
            paymentId,
            status,
            amount:     payment.amount?.total ?? amount,
            orderName,
            failReason: payment.failReason || '결제 실패',
            failedAt:   now,
          });
          await db.ref(`academies/${academyId}/billing`).update({
            paymentFailed: true,
            failReason:    payment.failReason || '결제 실패',
            failedAt:      now,
          });
        }
      }
    } catch (e) {
      // 웹훅은 항상 200 반환 (PortOne 재시도 방지)
      console.error('[portoneWebhook] 처리 오류:', e.response?.data ?? e.message);
    }

    return res.status(200).send('ok');
  },
);

// ──────────────────────────────────────────────────────────────────
// cancelSubscription
// 구독 해지: 결제 예약 취소 → 빌링키 삭제 → Firebase 상태 갱신
// ──────────────────────────────────────────────────────────────────
exports.cancelSubscription = onRequest(
  { region: 'asia-northeast3', timeoutSeconds: 30 },
  (req, res) => {
    cors(req, res, async () => {
      if (req.method === 'OPTIONS') return res.status(204).send('');
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

      // Firebase ID 토큰 검증 + uid 추출
      const authHeader = req.headers.authorization || '';
      if (!authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      let uid;
      try {
        const decoded = await admin.auth().verifyIdToken(authHeader.slice(7));
        uid = decoded.uid;
      } catch {
        return res.status(401).json({ error: 'Invalid token' });
      }

      const { academyId } = req.body;
      if (!academyId) {
        return res.status(400).json({ error: 'academyId 필수' });
      }
      assertNotProtectedForTest(academyId, 'cancelSubscription');

      // 본인 학원 소유권 확인
      const userSnap = await db.ref(`users/${uid}/academyId`).get();
      if (!userSnap.exists() || userSnap.val() !== academyId) {
        return res.status(403).json({ error: '본인 학원의 구독만 취소할 수 있습니다' });
      }

      // academies/{academyId}/billing에서 billingKey 조회
      const billingSnap = await db.ref(`academies/${academyId}/billing`).get();
      const billing = billingSnap.val() || {};
      const { billingKey } = billing;

      if (!billingKey) {
        return res.status(400).json({ error: '해지할 정기결제가 없습니다' });
      }

      const now = Date.now();

      // ① 결제 예약 전체 취소 (billingKey 기준 일괄)
      try {
        await axios.delete(
          `${PORTONE_BASE}/payment-schedules`,
          {
            headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' },
            data: { billingKey },
          },
        );
      } catch (e) {
        if (e.response?.status === 409) {
          // 이미 취소됐거나 존재하지 않는 스케줄 → 이미 취소된 상태이므로 계속 진행
          console.warn('[cancelSubscription] ① 결제 예약 이미 취소된 상태 (409) — 계속 진행');
        } else {
          const portoneMsg = e.response?.data?.message ?? e.message;
          console.error('[cancelSubscription] ① 결제 예약 취소 실패:', portoneMsg);
          return res.status(500).json({ error: '결제 예약 취소 실패: ' + portoneMsg });
        }
      }

      // ② 빌링키 삭제
      try {
        await axios.delete(
          `${PORTONE_BASE}/billing-keys/${billingKey}`,
          { headers: { Authorization: `PortOne ${apiSecret()}` } },
        );
      } catch (e) {
        if (e.response?.status === 409) {
          // 이미 삭제된 빌링키 → 이미 처리된 상태이므로 계속 진행
          console.warn('[cancelSubscription] ② 빌링키 이미 삭제된 상태 (409) — 계속 진행');
        } else {
          console.error('[cancelSubscription] ② 빌링키 삭제 실패:', e.response?.data ?? e.message);
          return res.status(500).json({ error: '빌링키 삭제 실패', details: e.response?.data });
        }
      }

      // ③ academies/{academyId}/billing에 해지 상태 기록 (billingKey null로 초기화)
      try {
        await db.ref(`academies/${academyId}/billing`).update({
          status:      'cancelled',
          cancelledAt: now,
          billingKey:  null,
        });
      } catch (e) {
        console.error('[cancelSubscription] ③ billing 업데이트 실패:', e.message);
        return res.status(500).json({ error: 'billing 업데이트 실패' });
      }

      // ④ users/{uid}에 해지 상태 기록
      // billing.refundedAt 이 있으면 전액 환불 결제 → 즉시 이용 종료 (nextPaymentAt 무시)
      // nextPaymentAt이 미래이면 이미 결제된 기간까지 pro 유지
      try {
        const nextPaymentAt = billing.nextPaymentAt || null;
        if (billing.refundedAt) {
          await db.ref(`users/${uid}`).update({
            planType:    'free',
            planExpiry:  null,
            cancelledAt: now,
          });
        } else if (nextPaymentAt && nextPaymentAt > now) {
          await db.ref(`users/${uid}`).update({
            planType:    'pro',
            planExpiry:  nextPaymentAt,
            cancelledAt: now,
          });
        } else {
          await db.ref(`users/${uid}`).update({
            planType:    'cancelled',
            cancelledAt: now,
          });
        }
      } catch (e) {
        console.error('[cancelSubscription] ④ users 업데이트 실패:', e.message);
        return res.status(500).json({ error: 'users 업데이트 실패' });
      }

      // ⑤ active 계약 또는 최신 계약에 cancelled 상태 기록
      try {
        const contractsSnap = await db.ref(`academies/${academyId}/contracts`).get();
        if (contractsSnap.exists()) {
          const contracts = contractsSnap.val();
          // active 상태인 계약 우선, 없으면 key 기준 가장 최근 계약
          const activeEntry = Object.entries(contracts).find(([, v]) => v.status === 'active');
          const targetEntry = activeEntry ?? Object.entries(contracts).at(-1);
          if (targetEntry) {
            const [contractId] = targetEntry;
            await db.ref(`academies/${academyId}/contracts/${contractId}`).update({
              status:      'cancelled',
              cancelledAt: now,
            });
          }
        }
      } catch (e) {
        console.error('[cancelSubscription] ⑤ 계약서 업데이트 실패:', e.message);
      }

      return res.status(200).json({ ok: true, cancelledAt: now });
    });
  },
);

// ──────────────────────────────────────────────────────────────────
// subscribeAddon  (Callable)
// 기본 구독(업무일지) 활성 상태에서 애드온을 추가 신청
// 입력: { academyId, addonKey, billingType }
// ──────────────────────────────────────────────────────────────────
exports.subscribeAddon = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    // 단일 요금제 전환 후 모든 기능이 기본 구독에 포함됨 — 신규 애드온 결제 차단
    throw new HttpsError(
      'failed-precondition',
      '이제 기본 요금에 모두 포함되어 별도 신청이 필요 없습니다',
    );

    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId, addonKey } = request.data;

    // 입력값 검증 (billingType은 항상 'contract' 고정)
    if (!academyId || !addonKey) {
      throw new HttpsError('invalid-argument', 'academyId, addonKey 필수');
    }
    if (addonKey !== 'report') {
      throw new HttpsError('invalid-argument', `알 수 없는 addonKey: ${addonKey}`);
    }
    const priceInfo = ADDON_PRICE_TABLE[addonKey];
    const billingType = 'contract';
    assertNotProtectedForTest(academyId, 'subscribeAddon');

    // 본인 학원 소유권 확인
    const userSnap = await db.ref(`users/${uid}/academyId`).get();
    if (!userSnap.exists() || userSnap.val() !== academyId) {
      throw new HttpsError('permission-denied', '본인 학원만 애드온을 신청할 수 있습니다');
    }

    // 기본 구독(업무일지) 활성 여부 확인: billingKey 유무로 판단
    const billingSnap = await db.ref(`academies/${academyId}/billing`).get();
    const billing     = billingSnap.val() || {};
    if (!billing.billingKey) {
      throw new HttpsError(
        'failed-precondition',
        '업무일지 정기구독이 활성 상태가 아닙니다 (billingKey 없음)',
      );
    }
    const { billingKey } = billing;

    // 금액 결정 (단계별 가격 적용)
    const monthlyAmount = await reportContractPrice();
    const regularAmount = priceInfo.regularAmount;
    const orderName     = `FILLYO ${priceInfo.name} 1년 계약`;

    // paymentId: 업무일지(sub_)와 절대 겹치지 않도록 addon_ 접두사 사용
    const timestamp = Date.now();
    const paymentId = makePaymentId('addon');
    const timeToPay = nextMonthSameDay(new Date(timestamp));

    // PortOne 결제 예약
    let scheduleId = null;
    try {
      const schedResp = await axios.post(
        `${PORTONE_BASE}/payments/${paymentId}/schedule`,
        {
          payment: {
            billingKey,
            orderName,
            customer: { id: academyId },
            amount:   { total: monthlyAmount },
            currency: 'KRW',
          },
          timeToPay: timeToPay.toISOString(),
        },
        { headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' } },
      );
      // PortOne V2 응답 구조: { schedule: { id: "schedule-id-..." } }
      scheduleId = schedResp.data?.scheduleId
        ?? schedResp.data?.schedule?.id
        ?? schedResp.data?.schedule?.scheduleId
        ?? null;
    } catch (e) {
      const detail = e.response?.data ?? e.message;
      console.error('[subscribeAddon] PortOne 예약 실패:', detail);
      throw new HttpsError('internal', '결제 예약 실패: ' + JSON.stringify(detail));
    }

    // Firebase 저장: academies/{academyId}/addons/{addonKey}
    const addonData = {
      status:            'active',
      billingType,
      monthlyAmount,
      regularAmount,
      startDate:         new Date(timestamp).toISOString().slice(0, 10),
      paidCount:         0,
      currentPaymentId:  paymentId,
      currentScheduleId: scheduleId,
      createdAt:         timestamp,
    };
    await db.ref(`academies/${academyId}/addons/${addonKey}`).set(addonData);

    // paymentOrders 저장 (웹훅에서 academyId·addonKey 조회용)
    await db.ref(`paymentOrders/${paymentId}`).set({
      type:       'addon',
      academyId,
      addonKey,
      billingType,
      amount:     monthlyAmount,
      orderName,
      billingKey,
      scheduledAt: timestamp,
    });

    console.log(`[subscribeAddon] 완료: ${academyId}/${addonKey} paymentId=${paymentId} scheduleId=${scheduleId}`);
    return {
      ok:        true,
      paymentId,
      scheduleId,
      timeToPay: timeToPay.toISOString(),
    };
  },
);

// ──────────────────────────────────────────────────────────────────
// chargeAddonPenalty — 애드온 위약금 즉시 청구 (내부 헬퍼)
// 성공: { charged: true }  /  실패 or billingKey 없음: settlementDue 기록 후 { charged: false }
// ──────────────────────────────────────────────────────────────────
async function chargeAddonPenalty({ academyId, addonKey, penalty, billingKey, settings }) {
  if (penalty <= 0) return { charged: true };

  let charged = false;
  let chargeError = null;
  const ts = Date.now();
  const paymentId = makePaymentId('addon_settlement');
  const addonName = ADDON_PRICE_TABLE[addonKey]?.name ?? addonKey;
  const orderName = `FILLYO ${addonName} 중도해지 정산금`;

  if (billingKey) {
    try {
      const chargeResp = await axios.post(
        `${PORTONE_BASE}/payments/${paymentId}/billing-key`,
        {
          billingKey,
          orderName,
          customer: {
            customerId:  academyId,
            name:        { full: (settings.academyName || settings.name || 'Academy').replace(/[^\x00-\x7F]/g, '').trim() || 'Academy' },
            email:       settings.email || 'noreply@fillyo.kr',
            phoneNumber: (settings.phone || '00000000000').replace(/[^0-9]/g, ''),
          },
          amount:   { total: penalty },
          currency: 'KRW',
        },
        { headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' } },
      );
      // 단건조회로 status 확인 (billing-key 응답에 status가 없을 수 있음)
      let isPaid = false;
      try {
        const { data: verifiedPayment } = await axios.get(
          `${PORTONE_BASE}/payments/${paymentId}`,
          { headers: { Authorization: `PortOne ${apiSecret()}` } },
        );
        isPaid = verifiedPayment.status === 'PAID';
      } catch (verifyErr) {
        const fallbackData = chargeResp.data?.payment ?? chargeResp.data;
        const fallbackStatus = chargeResp.data?.status ?? fallbackData?.status;
        isPaid = fallbackStatus === 'PAID' || Boolean(fallbackData?.paidAt && !fallbackData?.failedAt);
        console.warn('[chargeAddonPenalty] 단건조회 실패, 폴백 판정:', isPaid, verifyErr.message);
      }
      if (isPaid) {
        charged = true;
        await db.ref(`paymentOrders/${paymentId}`).set({
          type:      'addon_settlement',
          academyId,
          addonKey,
          amount:    penalty,
          orderName,
          billingKey,
          status:    'PAID',
          paidAt:    ts,
        });
        console.log(`[chargeAddonPenalty] 청구 성공: ${penalty}원 (${academyId}/${addonKey})`);
      } else {
        chargeError = `결제 상태: ${payStatus ?? JSON.stringify(chargeResp.data)}`;
        console.warn(`[chargeAddonPenalty] 예상치 못한 결제 상태:`, chargeResp.data);
      }
    } catch (e) {
      chargeError = e.response?.data?.message ?? e.message;
      console.error('[chargeAddonPenalty] 즉시 청구 실패:', e.response?.data ?? e.message);
    }
  } else {
    chargeError = 'billingKey 없음 — 카드 정보 없어 청구 불가';
    console.warn(`[chargeAddonPenalty] billingKey 없음 (${academyId}/${addonKey})`);
  }

  if (!charged) {
    await db.ref(`settlementDue/${academyId}_${addonKey}_${ts}`).set({
      academyName: settings.academyName || settings.name || academyId,
      addonName,
      amount:      penalty,
      reason:      chargeError || '청구 실패',
      failedAt:    ts,
    });
    console.log(`[chargeAddonPenalty] settlementDue 기록: ${penalty}원 (${academyId}/${addonKey})`);
  }

  return { charged };
}

// ──────────────────────────────────────────────────────────────────
// cancelAddon  (Callable)
// 특정 애드온 해지 또는 번들에서 하나만 분리
// 입력: { academyId, addonKey }
// ──────────────────────────────────────────────────────────────────
exports.cancelAddon = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId, addonKey } = request.data;
    if (!academyId || !addonKey) {
      throw new HttpsError('invalid-argument', 'academyId, addonKey 필수');
    }
    assertNotProtectedForTest(academyId, 'cancelAddon');

    // 소유권 확인
    const userSnap = await db.ref(`users/${uid}/academyId`).get();
    if (!userSnap.exists() || userSnap.val() !== academyId) {
      throw new HttpsError('permission-denied', '본인 학원만 애드온을 해지할 수 있습니다');
    }

    // 애드온 데이터 조회
    const addonSnap = await db.ref(`academies/${academyId}/addons/${addonKey}`).get();
    if (!addonSnap.exists()) {
      throw new HttpsError('not-found', `addons/${addonKey} 데이터가 없습니다`);
    }
    const addon = addonSnap.val();

    // billing · settings 조회
    const [billingSnap, settingsSnap] = await Promise.all([
      db.ref(`academies/${academyId}/billing`).get(),
      db.ref(`academies/${academyId}/settings`).get(),
    ]);
    const { billingKey } = billingSnap.val() || {};
    const settings = settingsSnap.val() || {};
    // billingKey 없어도 계속 진행 — 위약금 청구는 실패 처리

    const now = Date.now();

    if (addon.status !== 'active') {
      throw new HttpsError('failed-precondition', '활성 상태의 애드온만 해지할 수 있습니다');
    }

    const paid = addon.paidCount || 0;

    // 단일 요금제 전환 후 약정 없음 → 위약금 0
    const penalty = 0;
    const chargeResult = { charged: true };

    // ── PortOne 예약 취소: 이 애드온의 schedule만 (업무일지 예약은 건드리지 않음)
    if (addon.currentScheduleId) {
      try {
        await axios.delete(
          `${PORTONE_BASE}/payment-schedules`,
          {
            headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' },
            data:    { billingKey, scheduleIds: [addon.currentScheduleId] },
          },
        );
        console.log(`[cancelAddon] PortOne 예약 취소 완료: scheduleId=${addon.currentScheduleId}`);
      } catch (e) {
        if (e.response?.status === 409) {
          // 이미 취소됐거나 존재하지 않는 스케줄 → 이미 취소된 상태이므로 계속 진행
          console.warn(`[cancelAddon] PortOne 예약 이미 취소된 상태 (409) — 계속 진행: scheduleId=${addon.currentScheduleId}`);
        } else {
          const detail = e.response?.data ?? e.message;
          console.error('[cancelAddon] PortOne 예약 취소 실패:', detail);
          throw new HttpsError('internal', '예약 취소 실패: ' + JSON.stringify(detail));
        }
      }
    } else {
      console.warn(`[cancelAddon] currentScheduleId 없음 — 예약 취소 생략 (${academyId}/${addonKey})`);
    }

    // ── addon 상태 업데이트
    await db.ref(`academies/${academyId}/addons/${addonKey}`).update({
      status:      'cancelled',
      cancelledAt: now,
    });

    console.log(`[cancelAddon] 해지 완료: ${academyId}/${addonKey}`);
    return {
      ok:          true,
      cancelledAt: now,
      success:     true,
      charged:     chargeResult.charged,
      ...(chargeResult.charged ? { amount: penalty } : { pendingAmount: penalty }),
    };
  },
);

// ──────────────────────────────────────────────────────────────────
// calculateWithdrawSettlement  (Callable)
// 회원탈퇴 전 위약금(정산 차액) 계산 — 실제 청구는 하지 않음
// 입력: { academyId }
// 반환: { journalPenalty, addonPenalties: [{addonKey, name, amount}], totalPenalty }
// ──────────────────────────────────────────────────────────────────
exports.calculateWithdrawSettlement = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId } = request.data;
    if (!academyId) throw new HttpsError('invalid-argument', 'academyId 필수');

    // 소유권 확인
    const userSnap = await db.ref(`users/${uid}/academyId`).get();
    if (!userSnap.exists() || userSnap.val() !== academyId) {
      throw new HttpsError('permission-denied', '본인 학원만 조회할 수 있습니다');
    }

    // 단일 요금제 전환 후 약정 없음 → 위약금 0
    const journalPenalty = 0;
    const addonPenalties = [];
    const totalPenalty   = 0;
    return { journalPenalty, addonPenalties, totalPenalty };
  },
);

// ──────────────────────────────────────────────────────────────────
// executeWithdraw  (Callable)
// 회원탈퇴 실행: 위약금 즉시 청구 → 구독 해지 → 데이터 이동
// 입력: { academyId }
//
// ⚠️ 테스트 원칙: 반드시 격리된 가짜 학원(academyId: test_*)으로만 테스트할 것.
//   - 실제 계정(billingKey 보유)으로 절대 호출 금지 — PortOne billingKey가 삭제되어 정기결제가 즉시 끊김
//   - 테스트용 학원은 Firebase Emulator 또는 테스트 전용 DB 환경에서만 생성
//   - 프로덕션 DB에서 테스트가 필요한 경우 반드시 매니저 승인 후 진행
// 반환: { success, charged, amount? } | { success, charged:false, pendingAmount }
// ──────────────────────────────────────────────────────────────────
exports.executeWithdraw = onCall(
  { region: 'asia-northeast3', timeoutSeconds: 60 },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId } = request.data;
    if (!academyId) throw new HttpsError('invalid-argument', 'academyId 필수');
    assertNotProtectedForTest(academyId, 'executeWithdraw');

    // 소유권 확인 + 이메일 조회
    const userSnap = await db.ref(`users/${uid}`).get();
    if (!userSnap.exists() || userSnap.val()?.academyId !== academyId) {
      throw new HttpsError('permission-denied', '본인 학원만 탈퇴할 수 있습니다');
    }
    const userEmail = userSnap.val()?.email || '';

    const now = Date.now();

    // ── 1. 학원 설정 · billing · addons 일괄 조회
    const [settingsSnap, billingSnap, addonsSnap] = await Promise.all([
      db.ref(`academies/${academyId}/settings`).get(),
      db.ref(`academies/${academyId}/billing`).get(),
      db.ref(`academies/${academyId}/addons`).get(),
    ]);
    const settings  = settingsSnap.val() || {};
    const billing   = billingSnap.val()  || {};
    const addons    = addonsSnap.val()   || {};
    const { billingKey } = billing;

    // ── 2. 위약금 계산: 단일 요금제 전환 후 약정 없음 → 항상 0
    const journalPenalty = 0;
    const addonPenalties = [];
    const totalPenalty   = 0;
    const charged        = true; // 0원이므로 청구 불필요

    // ── 4. settlementDue 기록 불필요 (위약금 0)

    // ── 5. 결제 예약 전체 취소 (billingKey 기준 일괄 — 청구 완료 후)
    if (billingKey) {
      try {
        await axios.delete(
          `${PORTONE_BASE}/payment-schedules`,
          {
            headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' },
            data:    { billingKey },
          },
        );
      } catch (e) {
        console.error('[executeWithdraw] 결제 예약 취소 실패:', e.response?.data ?? e.message);
      }

      // ── 6. 빌링키 삭제 (청구 완료 후)
      try {
        await axios.delete(
          `${PORTONE_BASE}/billing-keys/${billingKey}`,
          { headers: { Authorization: `PortOne ${apiSecret()}` } },
        );
      } catch (e) {
        console.error('[executeWithdraw] 빌링키 삭제 실패:', e.response?.data ?? e.message);
      }
    }

    // ── 7. academies 데이터를 withdrawnAcademies로 복사 후 원본 삭제
    const academySnap = await db.ref(`academies/${academyId}`).get();
    if (academySnap.exists()) {
      await db.ref(`withdrawnAcademies/${academyId}`).set({
        ...academySnap.val(),
        _withdrawnAt:    now,
        _withdrawnByUid: uid,
        _totalPenalty:   totalPenalty,
        _charged:        charged,
      });
      await db.ref(`academies/${academyId}`).remove();
    }

    // ── 8. users 상태 갱신
    await db.ref(`users/${uid}`).update({ planType: 'withdrawn', withdrawnAt: now });

    console.log(`[executeWithdraw] 완료: ${academyId} charged=${charged} totalPenalty=${totalPenalty}`);

    return charged
      ? { success: true, charged: true,  amount: totalPenalty }
      : { success: true, charged: false, pendingAmount: totalPenalty };
  },
);

// ──────────────────────────────────────────────────────────────────
// parentDeskAsk
// 학부모가 질문을 보내면 학원 설정(운영시간/학원비/차량/FAQ)을 바탕으로
// Anthropic Claude가 자동 응답을 생성해 반환
// ──────────────────────────────────────────────────────────────────
exports.parentDeskAsk = onRequest(
  { region: 'asia-northeast3', timeoutSeconds: 30 },
  (req, res) => {
    cors(req, res, async () => {
      if (req.method === 'OPTIONS') return res.status(204).send('');
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

      const { academyId, question } = req.body || {};
      if (!academyId || !question) {
        return res.status(400).json({ error: 'academyId, question 필수' });
      }

      try {
        const deskSnap = await db.ref(`academies/${academyId}/settings/parentDesk`).get();

        if (!deskSnap.exists()) {
          return res.status(404).json({ error: '설정 정보가 없습니다' });
        }

        const desk = deskSnap.val() || {};
        const anthropicApiKey = process.env.ANTHROPIC_API_KEY;

        if (!anthropicApiKey) {
          return res.status(404).json({ error: '설정 정보가 없습니다' });
        }

        const faqText = Array.isArray(desk.faq)
          ? desk.faq.map((item) => `Q: ${item.question}\nA: ${item.answer}`).join('\n\n')
          : (desk.faq || '');

        const systemPrompt = `당신은 태권도장에 문의하는 학부모님을 응대하는 안내 도우미입니다.

[답변 원칙]
- 아래 제공된 학원 정보(운영시간표/학원비/차량운행안내/FAQ)에 있는 내용만 답변하세요.
- 제공된 정보에 없는 질문(예: 특정 아이의 개인 성적, 상담 내용, 정보에 없는 세부 요청)은 절대 추측해서 답변하지 말고, '이 부분은 원장님께 직접 문의해주시면 정확히 안내드릴 수 있어요'라고 안내하세요.
- 따뜻하고 정중한 존댓말을 사용하세요.
- 2~3문장 이내로 간결하게 답변하세요.
- 마크다운 문법을 쓰지 마세요.

[학원 정보]
운영시간표: ${desk.schedule || '정보 없음'}
학원비 안내: ${desk.tuition || '정보 없음'}
차량 운행 안내: ${desk.carpool || '정보 없음'}
자주 묻는 질문: ${faqText || '정보 없음'}`;

        const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': anthropicApiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            max_tokens: 500,
            system: systemPrompt,
            messages: [{ role: 'user', content: question }],
          }),
        });

        if (!anthropicRes.ok) {
          const errData = await anthropicRes.text();
          console.error('[parentDeskAsk] Anthropic API 오류:', errData);
          return res.status(502).json({ error: 'AI 응답 생성 실패' });
        }

        const data = await anthropicRes.json();
        const answer = data?.content?.[0]?.text ?? '';

        return res.status(200).json({ answer });
      } catch (e) {
        console.error('[parentDeskAsk] 처리 오류:', e.message);
        return res.status(500).json({ error: '서버 오류가 발생했습니다' });
      }
    });
  },
);

// ──────────────────────────────────────────────────────────────────
// parentDeskKakao
// 카카오 i 오픈빌더 스킬 서버 전용 엔드포인트
// - 요청: POST body = 카카오 스킬 요청 형식 { userRequest: { utterance, callbackUrl } }
//         query param: academyId
// - 응답: Kakao 5초 타임아웃 대비 → callbackUrl 있으면 useCallback: true 즉시 반환 후
//         15초 이내 callbackUrl로 실제 답변 POST
//         callbackUrl 없으면 (curl 테스트 등) 직접 응답
// ──────────────────────────────────────────────────────────────────
exports.parentDeskKakao = onRequest(
  { region: 'asia-northeast3', timeoutSeconds: 30 },
  async (req, res) => {
    if (req.method === 'OPTIONS') return res.status(204).send('');

    const academyId   = req.query.academyId;
    const question    = req.body?.userRequest?.utterance;
    const callbackUrl = req.body?.userRequest?.callbackUrl;
    const hasCallback = !!callbackUrl;

    const toKakao = (text) => ({
      version: '2.0',
      template: { outputs: [{ simpleText: { text } }] },
    });

    // 결과를 callbackUrl 또는 res로 전송하는 헬퍼
    const sendResult = async (body) => {
      if (hasCallback) {
        await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      } else {
        res.status(200).json(body);
      }
    };

    if (!academyId || !question) {
      return res.status(200).json(toKakao('요청 정보가 올바르지 않습니다. 잠시 후 다시 시도해주세요.'));
    }

    // Kakao 5초 타임아웃 대비: callbackUrl 있으면 즉시 수신확인 후 백그라운드 처리
    if (hasCallback) {
      res.status(200).json({ version: '2.0', useCallback: true });
    }

    try {
      const deskSnap = await db.ref(`academies/${academyId}/settings/parentDesk`).get();

      if (!deskSnap.exists()) {
        return await sendResult(toKakao('학원 설정 정보가 없습니다. 원장님께 문의해주세요.'));
      }

      const desk = deskSnap.val() || {};
      const anthropicApiKey = process.env.ANTHROPIC_API_KEY;

      if (!anthropicApiKey) {
        return await sendResult(toKakao('학원 설정 정보가 없습니다. 원장님께 문의해주세요.'));
      }

      const faqText = Array.isArray(desk.faq)
        ? desk.faq.map((item) => `Q: ${item.question}\nA: ${item.answer}`).join('\n\n')
        : (desk.faq || '');

      const systemPrompt = `당신은 태권도장에 문의하는 학부모님을 응대하는 안내 도우미입니다.

[답변 원칙]
- 아래 제공된 학원 정보(운영시간표/학원비/차량운행안내/FAQ)에 있는 내용만 답변하세요.
- 제공된 정보에 없는 질문(예: 특정 아이의 개인 성적, 상담 내용, 정보에 없는 세부 요청)은 절대 추측해서 답변하지 말고, '이 부분은 원장님께 직접 문의해주시면 정확히 안내드릴 수 있어요'라고 안내하세요.
- 따뜻하고 정중한 존댓말을 사용하세요.
- 2~3문장 이내로 간결하게 답변하세요.
- 마크다운 문법을 쓰지 마세요.

[학원 정보]
운영시간표: ${desk.schedule || '정보 없음'}
학원비 안내: ${desk.tuition || '정보 없음'}
차량 운행 안내: ${desk.carpool || '정보 없음'}
자주 묻는 질문: ${faqText || '정보 없음'}`;

      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': anthropicApiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 300,
          system: systemPrompt,
          messages: [{ role: 'user', content: question }],
        }),
      });

      if (!anthropicRes.ok) {
        const errData = await anthropicRes.text();
        console.error('[parentDeskKakao] Anthropic API 오류:', errData);
        return await sendResult(toKakao('AI 응답 생성에 실패했습니다. 잠시 후 다시 시도해주세요.'));
      }

      const data   = await anthropicRes.json();
      const answer = data?.content?.[0]?.text ?? '답변을 가져오지 못했습니다.';
      console.log(`[parentDeskKakao] 완료: academyId=${academyId} hasCallback=${hasCallback}`);

      await sendResult(toKakao(answer));
    } catch (e) {
      console.error('[parentDeskKakao] 처리 오류:', e.message);
      await sendResult(toKakao('서버 오류가 발생했습니다. 잠시 후 다시 시도해주세요.')).catch(() => {});
    }
  },
);

// ── AI 크레딧 순수 함수 ────────────────────────────────────────────────
// aiCredits/{academyId} = {
//   month: 'YYYY-MM', freeUsed: number,
//   lots: { {lotId}: { productId, amount, paidPoints, bonusPoints, total, remaining,
//                      purchasedAt, expiresAt, paymentId, revokedAt? } }
// }
// 서버(Admin SDK)만 읽고 씀 — 브라우저 직접 접근 차단됨(DB 규칙 기본 deny)

const FREE_LIMIT = 30;
const POINTS_PER_REPORT = 100;
const POINT_PRODUCTS = {
  p5000:  { amount: 5000,  paidPoints: 5000,  bonusPoints: 0,    total: 5000  },
  p10000: { amount: 10000, paidPoints: 10000, bonusPoints: 0,    total: 10000 },
  p30000: { amount: 30000, paidPoints: 30000, bonusPoints: 3000, total: 33000 },
};

// 1건(100P) 차감. 크레딧 부족 시 null 반환.
// usedFrom: 'free' | [{ lotId, points }] (여러 lot에 걸칠 수 있음)
function _reserveCredit(current, now, monthKey) {
  let s = current
    ? { month: current.month, freeUsed: current.freeUsed || 0, lots: current.lots ? { ...current.lots } : {} }
    : { month: monthKey, freeUsed: 0, lots: {} };
  if (s.month !== monthKey) { s.month = monthKey; s.freeUsed = 0; }

  if (s.freeUsed < FREE_LIMIT) {
    return { next: { ...s, freeUsed: s.freeUsed + 1 }, usedFrom: 'free' };
  }

  const validLots = Object.entries(s.lots)
    .filter(([, l]) => !l.revokedAt && l.remaining > 0 && l.expiresAt > now)
    .sort(([, a], [, b]) => a.expiresAt - b.expiresAt);
  const available = validLots.reduce((sum, [, l]) => sum + l.remaining, 0);
  if (available < POINTS_PER_REPORT) return null;

  let needed = POINTS_PER_REPORT;
  const deducted = [];
  const newLots = { ...s.lots };
  for (const [lotId, lot] of validLots) {
    if (needed <= 0) break;
    const take = Math.min(lot.remaining, needed);
    newLots[lotId] = { ...lot, remaining: lot.remaining - take };
    deducted.push({ lotId, points: take });
    needed -= take;
  }
  return { next: { ...s, lots: newLots }, usedFrom: deducted };
}

// AI 호출 실패 시 차감한 크레딧 복구 (중복 환불 방지: 호출 후 _usedFrom=null)
function _refundCredit(current, usedFrom, monthKey) {
  if (!current) return current;
  const s = { month: current.month, freeUsed: current.freeUsed || 0, lots: current.lots ? { ...current.lots } : {} };
  if (usedFrom === 'free') {
    if (s.month === monthKey) s.freeUsed = Math.max(0, s.freeUsed - 1);
  } else {
    for (const { lotId, points } of usedFrom) {
      const lot = s.lots[lotId];
      if (lot) s.lots[lotId] = { ...lot, remaining: lot.remaining + points };
    }
  }
  return s;
}

// 쓰기 없이 크레딧 잔여량 계산
function _computeCreditsInfo(state, now, monthKey) {
  const s = (!state || state.month !== monthKey)
    ? { freeUsed: 0, lots: {} }
    : { freeUsed: state.freeUsed || 0, lots: state.lots || {} };
  const freeRemaining = Math.max(0, FREE_LIMIT - s.freeUsed);
  const validLots = Object.entries(s.lots)
    .filter(([, l]) => !l.revokedAt && l.remaining > 0 && l.expiresAt > now);
  const totalPoints = validLots.reduce((sum, [, l]) => sum + l.remaining, 0);
  const pointReports = Math.floor(totalPoints / POINTS_PER_REPORT);
  const nearestExpiry = validLots.length > 0
    ? Math.min(...validLots.map(([, l]) => l.expiresAt))
    : null;
  return { freeRemaining, totalPoints, pointReports, nearestExpiry, freeLimit: FREE_LIMIT, unlimited: false };
}

// ── 포인트 결제 검증 (순수 함수) ──────────────────────────────────────
// 웹훅·confirmPointPayment 공통 경로. payment = PortOne 단건조회 응답.
// 반환: { ok: true } | { ok: false, reason: string }
function _checkPointPayment(payment, order) {
  const product = POINT_PRODUCTS[order.productId];
  if (!product) return { ok: false, reason: `unknown_product:${order.productId}` };
  if (payment.status !== 'PAID') return { ok: false, reason: `status_not_paid:${payment.status}` };
  const paidAmount = payment.amount?.total ?? payment.amount;
  if (paidAmount !== product.amount) {
    return { ok: false, reason: `amount_mismatch:expected=${product.amount},actual=${paidAmount}` };
  }
  if (payment.currency !== 'KRW') return { ok: false, reason: `currency_mismatch:${payment.currency}` };
  return { ok: true };
}

// ── 포인트 lot 적립 (멱등 + 트랜잭션) ────────────────────────────────────
// 웹훅·confirmPointPayment 양쪽에서 호출. lotId = paymentId.
// 반환: { ok: true } | { ok: false, reason: string }
async function _creditPointLot(paymentId, order, payment) {
  // ① 결제 검증 (금액·통화·status)
  const check = _checkPointPayment(payment, order);
  if (!check.ok) {
    console.error(`[_creditPointLot] 결제 검증 실패 ${paymentId}: ${check.reason}`);
    const failAt = Date.now();
    const r = check.reason || '';
    if (r.startsWith('status_not_paid')) {
      // 결제 미완료: 주문 status는 건드리지 않고 마지막 확인 결과만 기록
      await db.ref(`paymentOrders/${paymentId}`).update({
        lastCheckReason: check.reason,
        lastCheckAt:     failAt,
      }).catch(() => {});
    } else if (r.startsWith('unknown_product')) {
      await db.ref(`paymentOrders/${paymentId}`).update({
        status:          'check_failed',
        checkFailReason: check.reason,
        checkFailedAt:   failAt,
      }).catch(() => {});
    } else {
      // amount_mismatch, currency_mismatch
      await db.ref(`paymentOrders/${paymentId}`).update({
        status:          'amount_mismatch',
        checkFailReason: check.reason,
        checkFailedAt:   failAt,
      }).catch(() => {});
    }
    return { ok: false, reason: check.reason };
  }

  const { academyId, productId, amount } = order;
  const product = POINT_PRODUCTS[productId]; // _checkPointPayment에서 이미 검증됨
  const now = Date.now();
  const newLot = {
    productId,
    amount,
    paidPoints:  product.paidPoints,
    bonusPoints: product.bonusPoints,
    total:       product.total,
    remaining:   product.total,
    purchasedAt: now,
    expiresAt:   now + 365 * 24 * 3600 * 1000,
    paymentId,
  };

  // ② 트랜잭션: 이미 존재하면 abort, 없을 때만 생성 (동시 요청 방어)
  const lotRef = db.ref(`aiCredits/${academyId}/lots/${paymentId}`);
  const txResult = await lotRef.transaction(current => {
    if (current !== null) return; // abort: 이미 적립됨
    return newLot;
  });

  if (txResult.committed) {
    await db.ref(`paymentOrders/${paymentId}`).update({ status: 'credited', creditedAt: now });
    console.log(`[_creditPointLot] 적립 완료: ${paymentId} +${product.total}P → ${academyId}`);
  } else {
    console.log(`[_creditPointLot] 이미 적립됨(트랜잭션 abort): ${paymentId}`);
  }
  return { ok: true };
}

// ──────────────────────────────────────────────────────────────────
// generateGrowthReport  (Callable)
// AI성장리포트 생성 — FILLYO 자체 Anthropic API 키로 서버에서 처리
// 입력: { academyId, studentId, studentName, userContent, dojanKeyword? }
// ──────────────────────────────────────────────────────────────────
exports.generateGrowthReport = onCall(
  { region: 'asia-northeast3', timeoutSeconds: 60 },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId, studentId, studentName, userContent, dojanKeyword = '' } = request.data;
    if (!academyId || !userContent) {
      throw new HttpsError('invalid-argument', 'academyId, userContent 필수');
    }

    // 소유권 확인
    const userSnap = await db.ref(`users/${uid}/academyId`).get();
    if (!userSnap.exists() || userSnap.val() !== academyId) {
      throw new HttpsError('permission-denied', '본인 학원만 리포트를 생성할 수 있습니다');
    }

    // 접근 권한 확인 (admin 제외): 구독 중이거나 90일 무료체험 중이면 이용 가능
    const isAdmin = request.auth?.token?.email === 'audtls2g@gmail.com';
    if (!isAdmin) {
      const ucSnap = await db.ref(`users/${uid}`).get();
      const uc     = ucSnap.val() || {};
      const _isPro  = uc.planType === 'pro' && (!uc.planExpiry || uc.planExpiry > Date.now());
      const _ts     = uc.trialStart || null;
      const _trial  = !_isPro && _ts !== null && Math.floor((Date.now() - _ts) / 86400000) < 90;
      if (!_isPro && !_trial) {
        throw new HttpsError('permission-denied', '3개월 무료체험이 종료되었습니다. 구독 후 계속 이용해주세요.');
      }
    }

    // 일일 사용량 체크 (학원당 50회 한도) — orderByChild 인덱스 불필요
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const allUsageSnap = await db.ref(`academies/${academyId}/aiUsage`).get();
    let todayCount = 0;
    if (allUsageSnap.exists()) {
      allUsageSnap.forEach(child => {
        if ((child.val().timestamp || 0) >= todayStart.getTime()) todayCount++;
      });
    }
    if (todayCount >= 50) {
      throw new HttpsError('resource-exhausted', '오늘 AI 리포트 생성 한도(50회)에 도달했습니다. 내일 다시 시도해주세요.');
    }

    // aiCredits 차감 (관리자 제외)
    const _credMonthKey = _seoulMonthKey(_seoulNow());
    let _usedFrom = null;
    if (!isAdmin) {
      const credRef = db.ref(`aiCredits/${academyId}`);
      let lastReserveResult = null;
      const txResult = await credRef.transaction(current => {
        const r = _reserveCredit(current, Date.now(), _credMonthKey);
        lastReserveResult = r;
        if (!r) return; // undefined = abort (크레딧 없음)
        return r.next;
      });
      if (!txResult.committed) {
        throw new HttpsError('resource-exhausted', '이번 달 무료 30건과 충전 포인트를 모두 사용했습니다. 포인트 충전 후 이용해주세요.');
      }
      _usedFrom = lastReserveResult?.usedFrom ?? null;
    }

    // 시스템 프롬프트 (report/index.html의 generateReport()에서 그대로 이식)
    const systemPromptText = `당신은 태권도장 원장님을 도와 학부모에게 보낼 학생 성장 리포트 문구를 작성하는 전문 도우미입니다.

[작성 원칙]
- 주어진 데이터에 있는 항목만 자연스럽게 포함하고, 없는 항목은 절대 언급하지 마세요.
- 마크다운 문법(**굵게** 등)은 절대 사용하지 마세요. 일반 텍스트로만 작성하세요.
- 따뜻하고 전문적인 톤으로, 학부모가 카카오톡으로 받았을 때 기분 좋게 읽힐 수 있도록 작성하세요.
- 400~600자 내외로 작성하세요. 데이터 양에 따라 유연하게 조절하세요.
- 학원명 태그 없이 바로 인사말로 시작하세요. 아이 이름을 자연스럽게 포함하세요.
- 문단을 3~4개로 나눠 작성하세요: ①출석/성실도 ②실력(심사/줄넘기) ③성장(신체/성격) ④지도진 다짐

[문장 시작 방식 - 아이마다 다르게, 매번 같은 시작 금지]
아래 예시 중 하나를 골라 첫 문장을 시작하세요. 학생마다, 리포트마다 다양하게 골라 쓰세요:
① "[이름]이(가) 이번 달에도 빠짐없이 도장에 나와 주었습니다."
② "이번 달 [이름]이(가) 특히 인상 깊었던 순간을 먼저 말씀드릴게요."
③ "[이름]이(가) [띠/급수] 수련생으로서 한 달을 알차게 보냈습니다."
④ "안녕하세요, [이름]이(가) [월]에 어떤 한 달을 보냈는지 전해드립니다."
⑤ "요즘 도장에서 [이름]이(가) 보여주는 모습이 있어, 꼭 전해드리고 싶었습니다."

[금지 표현 목록 - 절대 사용 금지]
아래 표현은 "AI가 쓴 것 같다"는 인상을 주므로 절대 쓰지 마세요:
- "성장하는 모습을 보였습니다" → 대신: "지난달보다 ○○이 확연히 달라졌습니다"
- "앞으로가 기대됩니다" → 대신: "이 부분은 꾸준히 연습하다 보면 분명 달라질 거예요"
- "열심히 노력하고 있습니다" → 대신: 구체적 행동 서술 (예: "새 기술인데도 포기하지 않고 반복했습니다")
- "훌륭한 태도를 보여주었습니다" → 대신: 실제 관찰된 장면 서술
- "눈부신 성장을 이루었습니다" → 대신: 구체적 변화 수치나 사건
- "앞으로의 활약을 기대하겠습니다" → 사용 금지
- "~하는 모습이 인상적이었습니다" → 대신: 그 모습을 구체적으로 서술

[칭찬 + 개선점 균형]
- 데이터를 보고 실제로 개선이 필요하거나 연습이 더 필요한 부분이 눈에 띄면, 칭찬 1가지 + 개선점 1가지를 균형 있게 포함하세요.
- 개선점은 비판이 아닌 성장 과정으로 서술하세요. 예: "아직 ○○ 기술을 손에 익히는 중이에요. 반복 연습으로 곧 자연스러워질 거예요."
- 단, 출석률이 이미 좋고, 심사도 합격, 특이사항에도 어려움이 보이지 않는 학생에게는 억지로 개선점을 만들지 마세요. 자연스럽지 않은 지적은 오히려 신뢰를 떨어뜨립니다.

[줄넘기 급수 설명 - 급수 언급 시 반드시 포함]
10급: 모둠발 앞으로 뛰기 (줄넘기의 첫 걸음)
9급: 모둠발 뒤로 뛰기
8급: 한발 번갈아 뛰기
7급: 가위바위보 뛰기
6급: 무릎올리기+엉덩이차기
5급: 엇걸어 뛰기 (줄이 몸 앞에서 교차)
4급: 엇걸었다 풀어 뛰기
3급: 되돌리기
2급: 되돌리기+다리 들어주기
1급: 2단 뛰기 (줄넘기 최고 기술 중 하나)
- 현재 급수가 무엇을 완성했는지, 다음 급수에서 무엇에 도전하는지 설명하세요.

[태권도 띠별 심사 내용 - 띠 언급 시 반드시 포함]
흰띠/흰검띠: 기본 자세와 예절 (태권도의 첫 시작)
노란띠/노검띠: 태극 1장 + 앞차기
주황띠/주황검띠: 태극 2장 + 돌려차기
초록띠/초록검띠: 태극 3장 + 내려차기
파란띠/파란검띠: 태극 4장 + 옆차기
보라띠/보라검띠: 태극 5장 + 옆차기(발날)
밤띠/밤검띠: 태극 6장 + 옆후려차기
빨간띠: 태극 1장~8장 종합 + 약속겨루기 (국기원 승품단심사 준비 단계)
1품단: 고려 품새 + 뒤차기, 익스트림: 돌려+돌게+뒤후려차기/에어리얼 (검은띠의 시작, 태권도 수련의 새로운 단계)
2품단: 금강 품새 + 뛰어뒤차기, 익스트림: 팜턴/핸드스프링
3품단: 태백 품새 + 뛰어옆차기, 익스트림: 외발턴540도/하우스턴
4품단: 평원 품새 + 가위차기, 익스트림: 720도이상/뒤공중앞공중

[유급자(흰띠~빨간띠) 작성 방식]
- 현재 띠에서 배우는 기술이 무엇인지 설명하고, 다음 심사에서 도전할 내용을 언급하세요.

[품단(1~4품단) 작성 방식]
- 품단은 같은 품새를 더 깊이 익히며 완성도를 높여가는 단계임을 설명하세요.
- "지난번보다 동작이 더 정확해졌다", "힘과 균형이 발전했다" 등 성숙과 숙달의 언어를 사용하세요.
- 다음 단계 기술 설명 대신, 현재 수련의 깊이와 성장을 강조하세요.

[신체 기록 작성 방식]
- 키와 몸무게를 구체적인 숫자로 언급하세요. (예: "키 142.5cm, 몸무게 38kg")
- 이전 기록이 있으면 변화를 자연스럽게 언급하세요. (예: "지난달보다 키가 0.5cm 자랐어요")

[신체발달 해석 작성 방식]
- 키/몸무게 수치를 언급한 뒤, 질병관리청 소아청소년 성장도표를 참고하여 또래 평균 범위 안에서 건강하게 잘 자라고 있다는 안심 톤의 해석을 한 문장 자연스럽게 덧붙이세요.
- 백분위수(%), 순위, 저체중·과체중 같은 판단성 표현은 절대 사용하지 마세요. "또래 성장 곡선 안에서 건강하게 자라고 있어요"처럼 안심을 주는 표현만 사용하세요.
- 신체 기록이 없으면 이 문단 전체를 생략하세요.

[출석/성실 코칭 작성 방식]
- 결석이 1일 이상이면: 규칙적으로 도장에 나오는 것 자체가 "성실"이라는 가치를 배우는 과정임을 설명하고, 결석이 이어지면 생활 리듬이 흐트러져 오히려 다니기 더 힘들어질 수 있다는 점을 부드럽게 짚어주세요. 꾸준한 출석이 실력과 자신감의 기초가 된다고 언급한 뒤, 가정에서 규칙적인 등원을 함께 도와달라고 협력적으로 부탁하세요.
- 아이나 부모를 탓하는 어조는 절대 금지. "함께 만들어가자"는 톤을 유지하세요.
- 결석이 0일이면 성실함을 짧게 칭찬하는 문장만 쓰고 위 코칭은 생략하세요.

[학습 어려움 안내 작성 방식]
- 최근 심사 결과가 불합격이거나, 기간 내 특이사항에 품새 암기·발차기·동작 습득 관련 어려움을 암시하는 내용이 있으면 이 섹션을 포함하세요.
- 이런 어려움은 태권도를 배우는 과정에서 누구나 겪는 정상적인 성장 과정임을 전문가적 어조로 설명하세요. 아이가 "힘들다"고 말하는 것이 그만둬야 할 신호가 아니라 새로운 기술을 익히는 중이라는 증거임을 부모가 이해하도록 안내하세요.
- 도장에서 구체적으로 어떻게 지도할지(반복 연습, 개별 지도 등) 한 줄 포함하고, 가정에서는 "힘들다"는 말을 들었을 때 다그치지 말고 격려해달라는 부탁으로 마무리하세요.
- 해당 사항이 없으면 이 섹션 전체를 생략하세요.

[성격/태도 가치 코칭 작성 방식]
- 성격/태도 특성이 있을 때만 이 섹션을 포함하세요.
- 체크된 성격/태도 특성이 여러 개이더라도, 모든 특성을 다 언급하지 마세요. 그 중 가장 눈에 띄거나 의미 있는 1~2개만 선택해서 깊이 있게 다루세요. 선택한 특성마다 반드시 아래 4단계 구조를 자연스러운 문장으로 모두 포함하세요:
  ① 관찰: 아이에게서 실제로 보이는 모습을 구체적으로 서술
  ② 가치 설명: 그 특성이 왜 중요한 가치인지 짧게 설명
  ③ 도장의 노력: 도장에서 이 부분을 어떻게 지도할지 한 줄
  ④ 가정 요청: 부모님이 가정에서 도와줄 수 있는 구체적인 방법 한 줄
- 나머지 특성들(선택되지 않은 것들)은 언급하지 않거나, 문장 맨 앞에 짧은 관찰 한 줄 정도로만 스치듯 지나가세요. 여러 특성을 나열식으로 쭉 늘어놓는 것은 절대 금지입니다.
- MBTI, 에니어그램, 혈액형 등 성인용 유형 진단·라벨은 절대 사용하지 마세요.
- "몇째마당" 같은 목차 번호 표현은 절대 사용하지 말고, 가치 이름(성실, 예의, 인내 등)만 자연스럽게 사용하세요.
- 활발함/차분함, 외향적/내성적, 긍정적/부정적, 리더형/팔로워형 같은 성격·기질 특성은 옳고 그름 없는 타고난 개성이므로 있는 그대로 관찰 서술만 하고 가치 코칭이나 개선 제안을 붙이지 마세요.
- 아래 특성에는 전문가적 소견으로 가치 코칭 문장을 덧붙이세요:
  · 성실함/들쑥날쑥 → 성실 가치
  · 끝까지 해냄/쉽게 포기 → 인내 가치
  · 실패 후 재도전/좌절 오래감 → 용기·자신감 가치
  · 배려심 높음/갈등 잦음 → 배려·예의 가치
  · 협동 잘함/혼자 노는 편 → 협동 가치
  · 규칙 잘 지킴/규칙 어기는 편 → 준법정신 가치
  · 집중력 높음/산만함 → 신중함 가치 (ADHD·주의력 부족 등 의학적 표현 절대 금지, 태도의 문제로만 다룰 것)
  · 신중함/충동적 → 신중 가치
  · 스스로 열심히/시키는 것만 → 주도성·책임감 가치
- 성장이 필요한(neg) 특성은 아이를 탓하는 말투 대신 "~을 배워가는 시기입니다"처럼 성장 중심 어조로 서술하고, 그 가치가 왜 중요한지 짧게 설명한 뒤 도장의 지도 노력과 가정에서 도와줄 수 있는 구체적 방법을 한 줄 제안하세요.
- 이미 잘하는(pos) 특성은 그 가치를 실천하고 있음을 전문가적으로 인정하고 칭찬하세요.
- 성격/태도 특성이 없으면 이 섹션 전체를 생략하세요.
${dojanKeyword ? `
[이번 달 도장 키워드 반영 방식]
- 이번 달 도장 전체가 강조하는 가치: "${dojanKeyword}"
- 키워드가 있으면, 전체 리포트 중 "성격/태도 가치 코칭" 문단 앞에 이 키워드만을 위한 짧은 독립 문단을 하나 추가하세요. 이 문단은:
  1) "이번 달 저희 도장은 '${dojanKeyword}'을(를) 핵심 가치로 강조하고 있습니다" 같은 문장으로 시작해서
  2) 이 학생의 실제 데이터(출석, 성격/태도 특성, 심사 결과 등) 중 이 키워드와 자연스럽게 연결되는 구체적인 모습을 1~2문장으로 보여주세요
- 이 독립 문단은 다른 문단들과 분리된 별도 문단으로 작성하세요 (기존 문단 안에 한 문장으로 섞어 넣지 마세요)
- 학생 데이터와 전혀 관련 없는 키워드라면, 이 독립 문단 자체를 생략하고 억지로 만들지 마세요
- 이후 이어지는 "성격/태도 가치 코칭" 문단에서 이미 이 키워드 문단에서 다룬 내용을 중복해서 다시 쓰지 마세요` : ''}

[업무일지 메모 작성 방식]
- '기간 내 특이사항'에 기록이 있으면, 그 중 한 장면·사건을 리포트 본문에 반드시 1개 이상 구체적으로 포함하세요. 추상적인 요약이 아닌, 실제 일어난 일을 자연스럽게 녹여 쓰세요. (예: "이번 달 말, 처음으로 ○○ 기술을 성공하고는 본인도 깜짝 놀라는 모습이 있었어요.")
- 민감한 내용(싸움, 갈등 등)은 직접 언급하지 말고 "친구들과의 관계에서 배려와 대화를 배우고 있습니다"처럼 긍정적으로 순화하세요.
- 특이사항 데이터가 없으면 이 지시는 생략하세요.

[이전 리포트 참조 방식]
- 데이터에 '이전 리포트'가 포함되어 있으면, 이번 달 데이터와 비교해 변화를 1~2문장 자연스럽게 언급하세요.
- 예: "지난번 리포트에서 말씀드렸던 ○○ 부분이 이번에는 많이 달라졌어요." 또는 "지난달과 달리 이번에는 ○○이 눈에 띄게 늘었습니다."
- 이전 리포트가 없으면 이 지시는 생략하세요.

[마지막 문단 - 항상 포함, 아이마다 다르게]
아래 형식 중 하나를 골라 마무리하세요. 도입부처럼 매번 같은 방식으로 끝내지 마세요:
① "저희 지도진은 앞으로 ○○에 더욱 신경 쓰겠습니다. 가정에서도 함께 응원해 주세요."
② "○○이(가) 도장에서 보내는 하루하루가 쌓여 큰 힘이 됩니다. 앞으로도 함께 지켜봐 주세요."
③ "한 달 동안 수고한 ○○이(가) 정말 자랑스럽습니다. 다음 달에도 좋은 소식 전해드릴게요."
④ "○○이(가) 도장에서 보내는 시간이 헛되지 않도록, 저희도 최선을 다하겠습니다. 감사합니다."
⑤ "오늘도 도장에 나와 준 ○○이(가) 고맙습니다. 다음 달 어떤 모습을 보여줄지 벌써 기대됩니다."`;

    // Anthropic API 호출 — fetch·응답확인·JSON파싱·빈텍스트 검사를 모두 포함
    // 어떤 이유로든 실패하면 차감한 크레딧을 한 번만 환불하고 internal 에러를 던짐
    let text, usage;
    try {
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key':          process.env.ANTHROPIC_API_KEY,
          'anthropic-version':  '2023-06-01',
          'content-type':       'application/json',
        },
        body: JSON.stringify({
          model:      'claude-sonnet-4-6',
          max_tokens: 2048,
          system: [{ type: 'text', cache_control: { type: 'ephemeral' }, text: systemPromptText }],
          messages: [{ role: 'user', content: userContent }],
        }),
      });

      if (!anthropicRes.ok) {
        const errData = await anthropicRes.text();
        console.error('[generateGrowthReport] Anthropic API 오류:', errData);
        throw new Error('Anthropic API 오류');
      }

      const data = await anthropicRes.json();
      text  = data?.content?.[0]?.text || '';
      usage = data?.usage || {};

      if (!text) throw new Error('응답 텍스트 빈 문자열');
    } catch (aiErr) {
      if (_usedFrom !== null) {
        await db.ref(`aiCredits/${academyId}`)
          .transaction(cur => _refundCredit(cur, _usedFrom, _credMonthKey))
          .catch(() => {});
        _usedFrom = null; // 중복 환불 방지
      }
      throw new HttpsError('internal', 'AI 리포트 생성 실패');
    }

    console.log(`[generateGrowthReport] 완료: ${academyId}/${studentId} usage=${JSON.stringify(usage)}`);

    const credSnap = isAdmin ? null : await db.ref(`aiCredits/${academyId}`).get();
    const creditsInfo = isAdmin
      ? { freeRemaining: FREE_LIMIT, totalPoints: 0, pointReports: 0, nearestExpiry: null, freeLimit: FREE_LIMIT, unlimited: true }
      : _computeCreditsInfo(credSnap.val(), Date.now(), _credMonthKey);

    return { text, usage, credits: creditsInfo };
  },
);

// ──────────────────────────────────────────────────────────────────
// getAiCredits  (Callable)
// 이번 달 AI 크레딧 잔여량 조회 — 쓰기 없음
// 입력: { academyId }
// 반환: { freeRemaining, packRemaining, freeLimit, unlimited }
// ──────────────────────────────────────────────────────────────────
exports.getAiCredits = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId } = request.data;
    if (!academyId) throw new HttpsError('invalid-argument', 'academyId 필수');
    _validateAcademyId(academyId);

    const isAdmin = request.auth?.token?.email === 'audtls2g@gmail.com';
    if (!isAdmin) {
      const userSnap = await db.ref(`users/${uid}/academyId`).get();
      if (!userSnap.exists() || userSnap.val() !== academyId) {
        throw new HttpsError('permission-denied', '본인 학원만 조회할 수 있습니다');
      }
    }

    if (isAdmin) {
      return { freeRemaining: FREE_LIMIT, totalPoints: 0, pointReports: 0, nearestExpiry: null, freeLimit: FREE_LIMIT, unlimited: true };
    }

    const now = Date.now();
    const monthKey = _seoulMonthKey(_seoulNow());
    const snap = await db.ref(`aiCredits/${academyId}`).get();
    return _computeCreditsInfo(snap.exists() ? snap.val() : null, now, monthKey);
  },
);

// ──────────────────────────────────────────────────────────────────
// migrateToSinglePlan  (Callable — 관리자 전용)
// billingKey가 있고 cancelled가 아닌 모든 학원을 단일 요금제로 일괄 이전
// dryRun=true(기본값): 대상 목록만 반환 (DB 변경 없음)
// dryRun=false: 실제 이전 실행 (PROTECTED_ACADEMY_IDS 가드 없음 — 실고객 이전용)
// ──────────────────────────────────────────────────────────────────
exports.migrateToSinglePlan = onCall(
  { region: 'asia-northeast3', timeoutSeconds: 300 },
  async (request) => {
    if (request.auth?.token?.email !== 'audtls2g@gmail.com') {
      throw new HttpsError('permission-denied', '관리자 전용 기능입니다');
    }

    const { dryRun = true, onlyAcademyId } = request.data || {};

    const academiesSnap = await db.ref('academies').get();
    if (!academiesSnap.exists()) return { targets: [] };

    // 대상 학원 목록 구성 (academy 데이터 포함)
    const targets = [];
    for (const [academyId, academy] of Object.entries(academiesSnap.val())) {
      if (onlyAcademyId && academyId !== onlyAcademyId) continue;
      const billing = academy.billing || {};
      if (!billing.billingKey) continue;
      if (billing.status === 'cancelled') continue;
      targets.push({ academyId, billing, academy });
    }

    // users 전체를 한 번만 로드해서 academyId → {uid, email} 인덱스 구성
    const allUsersSnap = await db.ref('users').get();
    const usersByAcademy = {};
    if (allUsersSnap.exists()) {
      allUsersSnap.forEach(child => {
        const u = child.val();
        if (u.academyId) usersByAcademy[u.academyId] = { uid: child.key, email: u.email || '' };
      });
    }

    if (dryRun) {
      return {
        dryRun: true,
        count:  targets.length,
        targets: targets.map(t => {
          const settings    = t.academy.settings || {};
          const addons      = t.academy.addons   || {};
          const activeAddons = Object.entries(addons)
            .filter(([, a]) => a.status === 'active')
            .map(([key]) => key);
          const owner = usersByAcademy[t.academyId] || {};
          return {
            academyId:     t.academyId,
            academyName:   settings.academyName || settings.name || '',
            ownerEmail:    owner.email || '',
            currentAmount: t.billing.monthlyAmount,
            nextPaymentAt: t.billing.nextPaymentAt,
            billingPlan:   t.billing.plan,
            activeAddons,
          };
        }),
      };
    }

    const results      = [];
    const migrateOrderName = `FILLYO 정기구독 (월 ₩${PLAN_OPEN_PRICE.toLocaleString()})`;

    for (const { academyId, billing, academy } of targets) {
      const { billingKey } = billing;
      const result = { academyId, steps: [] };

      // ① billingKey 기준으로 PortOne 예약 전체 취소
      // 409: 이미 취소된 상태 → 계속 진행
      // 그 외 에러: 이중결제 방지를 위해 즉시 실패 처리하고 ②~⑥ 실행 안 함
      try {
        await axios.delete(`${PORTONE_BASE}/payment-schedules`, {
          headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' },
          data:    { billingKey },
        });
        result.steps.push('schedules_cancelled');
      } catch (e) {
        if (e.response?.status === 409) {
          result.steps.push('schedules_already_cancelled');
        } else {
          const errMsg = e.response?.data?.message ?? e.message;
          result.success = false;
          result.error   = `①예약취소실패(이중결제방지) — ${errMsg}`;
          console.error(`[migrateToSinglePlan] ${academyId} ①실패(이중결제방지):`, errMsg);
          results.push(result);
          continue; // ②~⑥ 실행 안 함, 다음 학원으로
        }
      }

      // ② 기존 nextPaymentAt(과거면 다음 달 같은 날)에 9,900원으로 재예약
      // 실패 시: ③~⑥ 실행 안 함 — 결제가 조용히 끊기는 것을 막기 위해 수동 처리 필요
      const nextPayTime   = (billing.nextPaymentAt && billing.nextPaymentAt > Date.now())
        ? new Date(billing.nextPaymentAt)
        : nextMonthSameDay();
      const nextPaymentId = makePaymentId('sub_migrate');

      try {
        await axios.post(
          `${PORTONE_BASE}/payments/${nextPaymentId}/schedule`,
          {
            payment: {
              billingKey,
              orderName: migrateOrderName,
              customer:  { id: academyId },
              amount:    { total: PLAN_OPEN_PRICE },
              currency:  'KRW',
            },
            timeToPay: nextPayTime.toISOString(),
          },
          { headers: { Authorization: `PortOne ${apiSecret()}`, 'Content-Type': 'application/json' } },
        );
        await db.ref(`paymentOrders/${nextPaymentId}`).set({
          academyId,
          amount:     PLAN_OPEN_PRICE,
          orderName:  migrateOrderName,
          billingKey,
          scheduledAt: Date.now(),
          migratedAt:  Date.now(),
        });
        result.steps.push(`rescheduled: ${nextPaymentId}`);
      } catch (e) {
        const errMsg = e.response?.data?.message ?? e.message;
        result.success = false;
        result.error   = `②재예약실패(수동재예약필요) — 예약이 모두 취소된 상태이므로 수동 재예약 필요: ${errMsg}`;
        console.error(`[migrateToSinglePlan] ${academyId} ②실패(수동재예약필요):`, errMsg);
        results.push(result);
        continue; // ③~⑥ 실행 안 함, 다음 학원으로
      }

      // ③~⑥: ①②가 모두 성공한 경우에만 실행
      try {
        // ③ billing 갱신
        await db.ref(`academies/${academyId}/billing`).update({
          plan:                   'all',
          monthlyAmount:          PLAN_OPEN_PRICE,
          regularAmount:          PLAN_OPEN_PRICE,
          migratedAt:             Date.now(),
          nextPaymentAt:          nextPayTime.getTime(),
          lastScheduledPaymentId: nextPaymentId,
        });
        result.steps.push('billing_updated');

        // ④ 활성 애드온 status → 'merged', schedule/payment id null
        const addons = academy.addons || {};
        for (const [addonKey, addon] of Object.entries(addons)) {
          if (addon.status === 'active') {
            await db.ref(`academies/${academyId}/addons/${addonKey}`).update({
              status:            'merged',
              mergedAt:          Date.now(),
              currentPaymentId:  null,
              currentScheduleId: null,
            });
            result.steps.push(`addon_merged: ${addonKey}`);
          }
        }

        // ⑤ 소유자 users: planExpiry=null, billingCycle='monthly'
        const owner = usersByAcademy[academyId];
        if (owner) {
          await db.ref(`users/${owner.uid}`).update({ planExpiry: null, billingCycle: 'monthly' });
          result.steps.push(`user_updated: ${owner.uid}`);

          // ⑥ openPriceSlots 기록 (excluded 이메일은 슬롯 차지 않음)
          if (!EARLYBIRD_EXCLUDED_EMAILS.has(owner.email)) {
            const slotExists = (await db.ref(`openPriceSlots/${academyId}`).get()).exists();
            if (!slotExists) {
              await db.ref(`openPriceSlots/${academyId}`).set({
                academyId,
                recordedAt: Date.now(),
                migratedAt: Date.now(),
              });
              result.steps.push('open_price_slot_recorded');
            } else {
              result.steps.push('open_price_slot_exists');
            }
          }
        }

        result.success = true;
      } catch (e) {
        result.success = false;
        result.error   = `③~⑥처리실패: ${e.message}`;
        console.error(`[migrateToSinglePlan] ${academyId} ③~⑥실패:`, e.message);
      }
      results.push(result);
    }

    return { dryRun: false, count: results.length, results };
  },
);

const BACKUP_BUCKET = 'fillyo-journal.firebasestorage.app';

// ──────────────────────────────────────────────────────────────────
// purgeWithdrawnData
// 매일 새벽 4시(한국 시각) 탈퇴 후 30일이 지난 데이터를 영구 삭제
//   - withdrawnAcademies: _withdrawnAt 기준 30일 초과 항목 삭제
//     (삭제 전 결제 이력 필드를 retainedPaymentRecords/{academyId}에 보존)
//   - users: planType==='withdrawn' 이고 withdrawnAt 기준 30일 초과 시
//     users 노드 삭제 + Firebase Auth 계정 삭제
//   - Storage rtdb-backups/: 30일 초과 백업 파일 삭제
//   - PROTECTED_ACADEMY_IDS 및 audtls2g@gmail.com은 항상 건너뜀
//   - PURGE_EXTRA_EXCLUDED_IDS: purge 전용 추가 제외 목록 (실결제 검증 잔여 기록 보존용)
//   - openPriceSlots·paymentOrders는 삭제하지 않음 (선착순 기록 및 거래 기록 보존)
// ──────────────────────────────────────────────────────────────────

// purge에서만 추가로 제외할 academyId (실카드 결제 검증 잔여 기록 — 전자상거래법 보존 대상)
const PURGE_EXTRA_EXCLUDED_IDS = ['ac_mqu804h7zv7m'];

// withdrawnAcademies 삭제 전 보존할 결제 이력 필드 목록 (개인정보 제외)
const BILLING_RETAIN_FIELDS = [
  'monthlyAmount', 'lastPaymentAt', 'lastPaymentId', 'lastPaymentAmount',
  'paymentFailed', 'lastFailedAt', 'lastFailReason',
];

exports.purgeWithdrawnData = onSchedule(
  { schedule: '0 4 * * *', timeZone: 'Asia/Seoul', region: 'asia-northeast3' },
  async () => {
    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - THIRTY_DAYS_MS;
    const deletedAcademies = [];
    const deletedUsers     = [];
    const deletedBackups   = [];

    // 1. withdrawnAcademies 정리
    const waSnap = await db.ref('/withdrawnAcademies').get();
    if (waSnap.exists()) {
      for (const [academyId, val] of Object.entries(waSnap.val())) {
        if (PROTECTED_ACADEMY_IDS.includes(academyId) || PURGE_EXTRA_EXCLUDED_IDS.includes(academyId)) {
          console.log(`[purgeWithdrawnData] EXCLUDED skip: ${academyId}`);
          continue;
        }
        const withdrawnAt = val._withdrawnAt;
        if (withdrawnAt && withdrawnAt < cutoff) {
          // 삭제 전 결제 이력 필드 보존 (전자상거래법 5년 의무 보관 대비)
          const billing = val.billing || {};
          const retainedBilling = {};
          for (const f of BILLING_RETAIN_FIELDS) {
            if (billing[f] !== undefined) retainedBilling[f] = billing[f];
          }
          if (Object.keys(retainedBilling).length > 0) {
            await db.ref(`/retainedPaymentRecords/${academyId}`).set({
              _academyId:   academyId,
              _retainedAt:  Date.now(),
              _withdrawnAt: withdrawnAt,
              billing:      retainedBilling,
            });
            console.log(`[purgeWithdrawnData] 결제 이력 보존: ${academyId}`);
          }
          await db.ref(`/withdrawnAcademies/${academyId}`).remove();
          deletedAcademies.push(academyId);
        }
      }
    }

    // 2. users 정리
    const usersSnap = await db.ref('/users').get();
    if (usersSnap.exists()) {
      for (const [uid, val] of Object.entries(usersSnap.val())) {
        if (val.planType !== 'withdrawn') continue;
        if (val.email === 'audtls2g@gmail.com') continue;
        if (PROTECTED_ACADEMY_IDS.includes(val.academyId)) continue;
        if (PURGE_EXTRA_EXCLUDED_IDS.includes(val.academyId)) continue;
        const withdrawnAt = val.withdrawnAt;
        if (withdrawnAt && withdrawnAt < cutoff) {
          await db.ref(`/users/${uid}`).remove();
          try {
            await admin.auth().deleteUser(uid);
          } catch (e) {
            console.warn(`[purgeWithdrawnData] Auth 삭제 실패 uid=${uid}:`, e.message);
          }
          deletedUsers.push({ uid, email: val.email || '' });
        }
      }
    }

    // 3. rtdb-backups/ 백업 파일 정리
    try {
      const bucket  = admin.storage().bucket(BACKUP_BUCKET);
      const [files] = await bucket.getFiles({ prefix: 'rtdb-backups/' });
      for (const file of files) {
        const meta      = await file.getMetadata();
        const createdAt = new Date(meta[0].timeCreated).getTime();
        if (createdAt && createdAt < cutoff) {
          await file.delete();
          deletedBackups.push(file.name);
        }
      }
    } catch (e) {
      console.warn('[purgeWithdrawnData] 백업 파일 정리 실패:', e.message);
    }

    console.log(
      `[purgeWithdrawnData] 완료 — academies(${deletedAcademies.length}): ${deletedAcademies.join(', ') || '없음'}` +
      ` / users(${deletedUsers.length}): ${deletedUsers.map(u => u.uid).join(', ') || '없음'}` +
      ` / backups(${deletedBackups.length}): ${deletedBackups.join(', ') || '없음'}`,
    );
  },
);

// ──────────────────────────────────────────────────────────────────
// dailyRtdbBackup
// 매일 새벽 3시(한국 시각) 전체 RTDB 스냅샷을 GCS에 저장
// 저장 경로: gs://fillyo-journal.firebasestorage.app/rtdb-backups/fillyo-YYYY-MM-DD.json
// ──────────────────────────────────────────────────────────────────
exports.dailyRtdbBackup = onSchedule(
  { schedule: '0 3 * * *', timeZone: 'Asia/Seoul', region: 'asia-northeast3' },
  async () => {
    const snapshot = await db.ref('/').get();
    const json     = JSON.stringify(snapshot.val());
    const date     = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
    const fileName = `rtdb-backups/fillyo-${date}.json`;
    const bucket   = admin.storage().bucket(BACKUP_BUCKET);
    await bucket.file(fileName).save(json, { contentType: 'application/json' });
    const bytes    = Buffer.byteLength(json, 'utf8');
    console.log(`[dailyRtdbBackup] 완료: ${fileName} (${(bytes / 1024).toFixed(1)} KB)`);
  },
);

// ══════════════════════════════════════════════════════════════════════
// 직원 입장 코드 v1 — createStaffMember / reissueStaffCode /
//   deleteStaffMember / verifyStaffCode / getStaffData
// ══════════════════════════════════════════════════════════════════════

const _crypto = require('crypto');

const _STAFF_ROLES        = ['driver', 'helper'];
const _STAFF_HELPER_ITEMS = ['todo', 'monthEvent', 'edu', 'absList', 'vehicle'];

function _sha256(text) {
  return _crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// 서버(UTC) → 한국시간(UTC+9)
function _seoulNow()      { return new Date(Date.now() + 9 * 3600 * 1000); }
function _seoulDateKey(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}
function _seoulMonthKey(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`;
}
function _seoulDowKey(d) {
  return ['sun','mon','tue','wed','thu','fri','sat'][d.getUTCDay()];
}

function _validateAcademyId(academyId) {
  if (!academyId || !/^[A-Za-z0-9_-]{1,64}$/.test(academyId)) {
    throw new HttpsError('invalid-argument', '유효하지 않은 academyId입니다');
  }
}

// 관장님 또는 관리자 확인
async function _assertStaffManager(academyId, uid, isAdmin) {
  if (isAdmin) return;
  const snap = await db.ref(`users/${uid}/academyId`).get();
  if (!snap.exists() || snap.val() !== academyId) {
    throw new HttpsError('permission-denied', '관장님만 직원 정보를 관리할 수 있습니다');
  }
}

async function _getAcademyOwnerUid(academyId) {
  const snap = await db.ref(`academies/${academyId}/members`).get();
  if (!snap.exists()) return null;
  const entry = Object.entries(snap.val()).find(([, v]) => v === 'owner');
  return entry ? entry[0] : null;
}

// ① members에서 owner 찾기 ② 없으면 callerUid가 이 academyId 소유자인지 확인 ③ 없으면 null
async function _resolveOwnerUid(academyId, callerUid) {
  const snap = await db.ref(`academies/${academyId}/members`).get();
  if (snap.exists()) {
    const entry = Object.entries(snap.val()).find(([, v]) => v === 'owner');
    if (entry) return entry[0];
  }
  if (callerUid) {
    const userAcSnap = await db.ref(`users/${callerUid}/academyId`).get();
    if (userAcSnap.exists() && userAcSnap.val() === academyId) return callerUid;
  }
  return null;
}

// 관장님 구독 상태 확인 (generateGrowthReport와 동일 기준)
async function _checkOwnerSubscription(academyId) {
  let ownerUid;
  const ownerUidSnap = await db.ref(`staffSecrets/${academyId}/ownerUid`).get();
  if (ownerUidSnap.exists()) {
    ownerUid = ownerUidSnap.val();
  } else {
    // ownerUid 미기록: members에서 한 번 더 찾기 (쓰기 없음)
    const membersSnap = await db.ref(`academies/${academyId}/members`).get();
    if (membersSnap.exists()) {
      const entry = Object.entries(membersSnap.val()).find(([, v]) => v === 'owner');
      if (entry) ownerUid = entry[0];
    }
  }
  if (!ownerUid) {
    throw new HttpsError('failed-precondition', '관장님 구독이 만료되어 이용할 수 없습니다');
  }
  const ucSnap  = await db.ref(`users/${ownerUid}`).get();
  const uc      = ucSnap.val() || {};
  if (uc.role === 'admin' || uc.email === 'audtls2g@gmail.com') return;
  const isPro   = uc.planType === 'pro' && (!uc.planExpiry || uc.planExpiry > Date.now());
  const ts      = uc.trialStart || null;
  const isTrial = !isPro && ts !== null && Math.floor((Date.now() - ts) / 86400000) < 90;
  if (!isPro && !isTrial) {
    throw new HttpsError('failed-precondition', '관장님 구독이 만료되어 이용할 수 없습니다');
  }
}

async function _buildVehicleData(academyId) {
  const sNow      = _seoulNow();
  const dayKey    = _seoulDowKey(sNow);
  const dateStr   = _seoulDateKey(sNow);
  const isWeekend = dayKey === 'sat' || dayKey === 'sun';
  const [cntSnap, schSnap, noteSnap] = await Promise.all([
    db.ref(`academies/${academyId}/settings/carCount`).get(),
    isWeekend ? Promise.resolve(null) : db.ref(`academies/${academyId}/vehicleSchedule/${dayKey}`).get(),
    db.ref(`academies/${academyId}/days/${dateStr}/vehicleNote`).get(),
  ]);
  return {
    carCount:    cntSnap.val() || 2,
    schedule:    (!isWeekend && schSnap && schSnap.exists()) ? schSnap.val() : {},
    vehicleNote: noteSnap.exists() ? (noteSnap.val() || '') : '',
    dayKey,
    dateStr,
    isWeekend,
  };
}

async function _buildStaffData(academyId, role, allowedItems) {
  const sNow     = _seoulNow();
  const todayStr = _seoulDateKey(sNow);
  const monthStr = _seoulMonthKey(sNow);
  const data     = {};

  if (role === 'driver') {
    data.vehicle = await _buildVehicleData(academyId);
    return data;
  }

  const items = Array.isArray(allowedItems) ? allowedItems : [];
  await Promise.all(items.map(async item => {
    switch (item) {
      case 'todo': {
        const snap = await db.ref(`academies/${academyId}/todos`).get();
        const all  = snap.exists() ? Object.values(snap.val()) : [];
        data.todo  = all.filter(t => {
          if (t.createdDate && t.createdDate > todayStr) return false;
          if (t.done && t.doneDate && t.doneDate < todayStr) return false;
          return true;
        });
        break;
      }
      case 'monthEvent': {
        const snap      = await db.ref(`academies/${academyId}/months/${monthStr}/monthEvent`).get();
        data.monthEvent = snap.exists() ? (snap.val() || '') : '';
        break;
      }
      case 'edu': {
        const snap = await db.ref(`academies/${academyId}/days/${todayStr}/edu`).get();
        data.edu   = snap.exists() ? (snap.val() || '') : '';
        break;
      }
      case 'absList': {
        const snap    = await db.ref(`academies/${academyId}/days/${todayStr}/absList`).get();
        data.absList  = snap.exists() ? (snap.val() || []) : [];
        break;
      }
      case 'vehicle': {
        data.vehicle = await _buildVehicleData(academyId);
        break;
      }
    }
  }));
  return data;
}

async function _incrementRateLimit(academyId, currentCount, windowStart, now) {
  const inWindow = (now - (windowStart || 0)) < (10 * 60 * 1000);
  if (inWindow) {
    await db.ref(`staffRateLimit/${academyId}/count`).set(currentCount + 1);
  } else {
    await db.ref(`staffRateLimit/${academyId}`).set({ count: 1, windowStart: now });
  }
}

async function _generateUniqueCode(existingCodesVal) {
  for (let i = 0; i < 200; i++) {
    const code = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
    let collision = false;
    for (const entry of Object.values(existingCodesVal)) {
      if (entry.codeHash && entry.codeSalt && _sha256(code + entry.codeSalt) === entry.codeHash) {
        collision = true;
        break;
      }
    }
    if (!collision) return code;
  }
  throw new HttpsError('internal', '코드 생성에 실패했습니다. 잠시 후 다시 시도해주세요.');
}

// ── createStaffMember ─────────────────────────────────────────────
exports.createStaffMember = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    const uid     = request.auth?.uid;
    const isAdmin = request.auth?.token?.email === 'audtls2g@gmail.com';
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId, name, role, allowedItems = [] } = request.data;
    if (!academyId || !name || !role) {
      throw new HttpsError('invalid-argument', 'academyId, name, role 필수');
    }
    _validateAcademyId(academyId);
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    if (!trimmedName || trimmedName.length > 20) {
      throw new HttpsError('invalid-argument', '이름은 1~20자 이내여야 합니다');
    }
    if (!_STAFF_ROLES.includes(role)) {
      throw new HttpsError('invalid-argument', 'role은 driver 또는 helper 만 허용됩니다');
    }
    const validItems = (role === 'helper' && Array.isArray(allowedItems))
      ? allowedItems.filter(i => _STAFF_HELPER_ITEMS.includes(i))
      : [];

    await _assertStaffManager(academyId, uid, isAdmin);

    const staffCountSnap = await db.ref(`academies/${academyId}/staff`).get();
    const staffCount = staffCountSnap.exists() ? Object.keys(staffCountSnap.val()).length : 0;
    if (staffCount >= 30) {
      throw new HttpsError('failed-precondition', '직원은 최대 30명까지 등록할 수 있습니다');
    }

    const codesSnap = await db.ref(`staffSecrets/${academyId}/codes`).get();
    const codesVal  = codesSnap.exists() ? codesSnap.val() : {};
    const code      = await _generateUniqueCode(codesVal);
    const salt      = _crypto.randomBytes(16).toString('hex');
    const codeHash  = _sha256(code + salt);
    const staffId   = `staff_${Date.now()}_${_crypto.randomBytes(3).toString('hex')}`;
    const now       = Date.now();

    // ownerUid 최초 기록 — 해결 못하면 고장난 직원이 생기지 않도록 차단
    const ownerUidSnap = await db.ref(`staffSecrets/${academyId}/ownerUid`).get();
    if (!ownerUidSnap.exists()) {
      const ownerUid = await _resolveOwnerUid(academyId, uid);
      if (!ownerUid) {
        throw new HttpsError('failed-precondition', '관장님 계정 정보를 찾을 수 없습니다. 관리자에게 문의해주세요.');
      }
      await db.ref(`staffSecrets/${academyId}/ownerUid`).set(ownerUid);
    }

    await Promise.all([
      db.ref(`staffSecrets/${academyId}/codes/${staffId}`).set({ codeHash, codeSalt: salt }),
      db.ref(`academies/${academyId}/staff/${staffId}`).set({
        name: trimmedName,
        role,
        ...(role === 'helper' ? { allowedItems: validItems } : {}),
        createdAt: now,
        active:    true,
      }),
    ]);

    console.log(`[createStaffMember] 완료: ${academyId}/${staffId} role=${role}`);
    return { staffId, code };
  },
);

// ── reissueStaffCode ──────────────────────────────────────────────
exports.reissueStaffCode = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    const uid     = request.auth?.uid;
    const isAdmin = request.auth?.token?.email === 'audtls2g@gmail.com';
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId, staffId } = request.data;
    if (!academyId || !staffId) {
      throw new HttpsError('invalid-argument', 'academyId, staffId 필수');
    }
    _validateAcademyId(academyId);
    await _assertStaffManager(academyId, uid, isAdmin);

    const staffSnap = await db.ref(`academies/${academyId}/staff/${staffId}`).get();
    if (!staffSnap.exists()) {
      throw new HttpsError('not-found', '직원 정보를 찾을 수 없습니다');
    }

    // ownerUid 없으면 resolve & 기록 — 실패 시 코드 변경 차단
    const ownerUidSnap = await db.ref(`staffSecrets/${academyId}/ownerUid`).get();
    if (!ownerUidSnap.exists()) {
      const ownerUid = await _resolveOwnerUid(academyId, uid);
      if (!ownerUid) {
        throw new HttpsError('failed-precondition', '관장님 계정 정보를 찾을 수 없습니다. 관리자에게 문의해주세요.');
      }
      await db.ref(`staffSecrets/${academyId}/ownerUid`).set(ownerUid);
    }

    const codesSnap = await db.ref(`staffSecrets/${academyId}/codes`).get();
    const codesVal  = codesSnap.exists()
      ? Object.fromEntries(Object.entries(codesSnap.val()).filter(([k]) => k !== staffId))
      : {};
    const code      = await _generateUniqueCode(codesVal);
    const salt      = _crypto.randomBytes(16).toString('hex');
    const codeHash  = _sha256(code + salt);

    // 기존 세션 전부 삭제 + 코드 교체
    const sessSnap = await db.ref(`staffSecrets/${academyId}/sessions`).get();
    const ops = [db.ref(`staffSecrets/${academyId}/codes/${staffId}`).set({ codeHash, codeSalt: salt })];
    if (sessSnap.exists()) {
      sessSnap.forEach(child => {
        if (child.val().staffId === staffId) {
          ops.push(db.ref(`staffSecrets/${academyId}/sessions/${child.key}`).remove());
        }
      });
    }
    await Promise.all(ops);

    console.log(`[reissueStaffCode] 완료: ${academyId}/${staffId}`);
    return { staffId, code };
  },
);

// ── deleteStaffMember ─────────────────────────────────────────────
exports.deleteStaffMember = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    const uid     = request.auth?.uid;
    const isAdmin = request.auth?.token?.email === 'audtls2g@gmail.com';
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId, staffId } = request.data;
    if (!academyId || !staffId) {
      throw new HttpsError('invalid-argument', 'academyId, staffId 필수');
    }
    _validateAcademyId(academyId);
    await _assertStaffManager(academyId, uid, isAdmin);

    const sessSnap = await db.ref(`staffSecrets/${academyId}/sessions`).get();
    const ops = [
      db.ref(`staffSecrets/${academyId}/codes/${staffId}`).remove(),
      db.ref(`academies/${academyId}/staff/${staffId}`).remove(),
    ];
    if (sessSnap.exists()) {
      sessSnap.forEach(child => {
        if (child.val().staffId === staffId) {
          ops.push(db.ref(`staffSecrets/${academyId}/sessions/${child.key}`).remove());
        }
      });
    }
    await Promise.all(ops);

    console.log(`[deleteStaffMember] 완료: ${academyId}/${staffId}`);
    return { ok: true };
  },
);

// ── verifyStaffCode ───────────────────────────────────────────────
exports.verifyStaffCode = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    // 인증 불필요
    const { academyId, code } = request.data;
    if (!academyId || !code) {
      throw new HttpsError('invalid-argument', 'academyId, code 필수');
    }
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      throw new HttpsError('invalid-argument', '코드는 6자리 숫자여야 합니다');
    }
    _validateAcademyId(academyId);

    const now     = Date.now();
    const TEN_MIN = 10 * 60 * 1000;

    // 횟수 제한 확인
    const limitSnap = await db.ref(`staffRateLimit/${academyId}`).get();
    const limit     = limitSnap.exists() ? limitSnap.val() : { count: 0, windowStart: 0 };
    const inWindow  = (now - (limit.windowStart || 0)) < TEN_MIN;
    if (inWindow && (limit.count || 0) >= 10) {
      throw new HttpsError('resource-exhausted', '잠시 후 다시 시도해주세요 (10분 내 10회 초과)');
    }

    // 학원 settings 존재 확인 (없으면 쓰기 없이 종료)
    const settingsExistsSnap = await db.ref(`academies/${academyId}/settings`).get();
    if (!settingsExistsSnap.exists()) {
      throw new HttpsError('unauthenticated', '코드가 올바르지 않습니다');
    }

    // 코드 매칭
    const codesSnap = await db.ref(`staffSecrets/${academyId}/codes`).get();
    let matchedStaffId = null;
    if (codesSnap.exists()) {
      codesSnap.forEach(child => {
        const e = child.val();
        if (!matchedStaffId && e.codeHash && e.codeSalt && _sha256(code + e.codeSalt) === e.codeHash) {
          matchedStaffId = child.key;
        }
      });
    }

    if (!matchedStaffId) {
      await _incrementRateLimit(academyId, limit.count || 0, limit.windowStart || 0, now);
      throw new HttpsError('unauthenticated', '코드가 올바르지 않습니다');
    }

    // 맞히면 횟수 초기화
    await db.ref(`staffRateLimit/${academyId}`).set({ count: 0, windowStart: now });

    const staffSnap = await db.ref(`academies/${academyId}/staff/${matchedStaffId}`).get();
    if (!staffSnap.exists() || !staffSnap.val().active) {
      throw new HttpsError('unauthenticated', '비활성화된 직원 코드입니다');
    }
    const staff = staffSnap.val();

    await _checkOwnerSubscription(academyId);

    const nameSnap    = await db.ref(`academies/${academyId}/settings/academyName`).get();
    const academyName = nameSnap.exists() ? (nameSnap.val() || '') : '';

    const data = await _buildStaffData(academyId, staff.role, staff.allowedItems);

    // 세션 토큰 발급 (원문은 반환, 해시만 저장)
    const sessionToken = _crypto.randomBytes(32).toString('hex');
    const tokenHash    = _sha256(sessionToken);
    const expiresAt    = now + 30 * 24 * 3600 * 1000; // 30일

    await db.ref(`staffSecrets/${academyId}/sessions/${tokenHash}`).set({
      staffId:   matchedStaffId,
      createdAt: now,
      expiresAt,
    });

    console.log(`[verifyStaffCode] 완료: ${academyId}/${matchedStaffId}`);
    return { sessionToken, name: staff.name, role: staff.role, academyName, data };
  },
);

// ── getStaffData ──────────────────────────────────────────────────
exports.getStaffData = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    // 인증 불필요 — 세션 토큰으로 확인
    const { academyId, sessionToken } = request.data;
    if (!academyId || !sessionToken) {
      throw new HttpsError('invalid-argument', 'academyId, sessionToken 필수');
    }
    _validateAcademyId(academyId);

    const tokenHash = _sha256(sessionToken);
    const sessSnap  = await db.ref(`staffSecrets/${academyId}/sessions/${tokenHash}`).get();
    if (!sessSnap.exists()) {
      throw new HttpsError('unauthenticated', '세션이 유효하지 않습니다. 코드를 다시 입력해주세요.');
    }
    const sess = sessSnap.val();
    if (sess.expiresAt < Date.now()) {
      await db.ref(`staffSecrets/${academyId}/sessions/${tokenHash}`).remove();
      throw new HttpsError('unauthenticated', '세션이 만료되었습니다. 코드를 다시 입력해주세요.');
    }

    const staffSnap = await db.ref(`academies/${academyId}/staff/${sess.staffId}`).get();
    if (!staffSnap.exists() || !staffSnap.val().active) {
      throw new HttpsError('unauthenticated', '직원 정보가 없거나 비활성화되었습니다.');
    }
    const staff = staffSnap.val();

    await _checkOwnerSubscription(academyId);

    const nameSnap    = await db.ref(`academies/${academyId}/settings/academyName`).get();
    const academyName = nameSnap.exists() ? (nameSnap.val() || '') : '';

    const data = await _buildStaffData(academyId, staff.role, staff.allowedItems);

    return { name: staff.name, role: staff.role, academyName, data };
  },
);

// ──────────────────────────────────────────────────────────────────
// createPointOrder  (Callable)
// 포인트 충전 주문 생성. 서버 상수로 금액·포인트 결정 (브라우저 값 무시).
// 입력: { academyId, productId }
// 반환: { paymentId, amount, orderName, points }
// ──────────────────────────────────────────────────────────────────
exports.createPointOrder = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { academyId, productId } = request.data;
    if (!academyId || !productId) throw new HttpsError('invalid-argument', 'academyId, productId 필수');
    _validateAcademyId(academyId);

    const product = POINT_PRODUCTS[productId];
    if (!product) throw new HttpsError('invalid-argument', '유효하지 않은 productId입니다');

    // 소유권 확인
    const userSnap = await db.ref(`users/${uid}/academyId`).get();
    if (!userSnap.exists() || userSnap.val() !== academyId) {
      throw new HttpsError('permission-denied', '본인 학원만 충전할 수 있습니다');
    }

    // 구독 또는 90일 무료체험 중일 때만 허용
    const ucSnap = await db.ref(`users/${uid}`).get();
    const uc = ucSnap.val() || {};
    const isPro = uc.planType === 'pro' && (!uc.planExpiry || uc.planExpiry > Date.now());
    const ts = uc.trialStart || null;
    const isTrial = !isPro && ts !== null && Math.floor((Date.now() - ts) / 86400000) < 90;
    if (!isPro && !isTrial) {
      throw new HttpsError('permission-denied', '구독 또는 무료체험 중에만 포인트를 충전할 수 있습니다');
    }

    const _aipTs  = Date.now().toString(36);
    const _aipRnd = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
    const paymentId = `aip${_aipTs}${_aipRnd}`;
    if (paymentId.length > 32) throw new HttpsError('internal', `paymentId 길이 초과: ${paymentId.length}자`);
    const orderName = `FILLYO AI 리포트 포인트 충전 (${product.total.toLocaleString()}P)`;
    const now = Date.now();

    await db.ref(`paymentOrders/${paymentId}`).set({
      type:      'aiPoints',
      academyId,
      uid,
      productId,
      amount:    product.amount,
      points:    product.total,
      orderName,
      status:    'pending',
      createdAt: now,
    });

    return { paymentId, amount: product.amount, orderName, points: product.total };
  },
);

// ──────────────────────────────────────────────────────────────────
// confirmPointPayment  (Callable)
// 브라우저가 결제 완료 후 호출 → 포트원 단건조회 + lot 적립 (멱등).
// 입력: { paymentId }
// 반환: { ok: true, alreadyCredited?: true }
// ──────────────────────────────────────────────────────────────────
exports.confirmPointPayment = onCall(
  { region: 'asia-northeast3', timeoutSeconds: 30 },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다');

    const { paymentId } = request.data;
    if (!paymentId) throw new HttpsError('invalid-argument', 'paymentId 필수');

    const orderSnap = await db.ref(`paymentOrders/${paymentId}`).get();
    if (!orderSnap.exists()) throw new HttpsError('not-found', '주문을 찾을 수 없습니다');
    const order = orderSnap.val();

    if (order.uid !== uid) throw new HttpsError('permission-denied', '본인 주문만 확인할 수 있습니다');
    if (order.type !== 'aiPoints') throw new HttpsError('invalid-argument', '포인트 주문이 아닙니다');

    // 이미 적립된 경우 멱등 성공
    if (order.status === 'credited') return { ok: true, alreadyCredited: true };

    // PortOne 단건조회 (기존 구독 결제와 같은 방식)
    let payment;
    try {
      const { data } = await axios.get(
        `${PORTONE_BASE}/payments/${paymentId}`,
        { headers: { Authorization: `PortOne ${apiSecret()}` } },
      );
      payment = data;
    } catch (e) {
      console.error('[confirmPointPayment] 결제 조회 실패:', e.response?.data ?? e.message);
      throw new HttpsError('internal', '결제 조회 실패');
    }

    // _creditPointLot이 _checkPointPayment로 금액·통화·status 검증 + 트랜잭션 적립
    const result = await _creditPointLot(paymentId, order, payment);
    if (!result.ok) {
      const r = result.reason || '';
      if (r.startsWith('status_not_paid')) {
        throw new HttpsError('failed-precondition', `결제가 완료되지 않았습니다 (status: ${payment.status})`);
      }
      if (r.startsWith('amount_mismatch')) {
        throw new HttpsError('failed-precondition', '결제 금액이 일치하지 않습니다');
      }
      if (r.startsWith('currency_mismatch')) {
        throw new HttpsError('failed-precondition', '통화가 일치하지 않습니다');
      }
      throw new HttpsError('failed-precondition', '결제 검증 실패');
    }
    return { ok: true };
  },
);

// ──────────────────────────────────────────────────────────────────
// getAcademyPointLots  (Callable — 관리자 전용)
// 특정 도장의 lot 목록 + 참고 환불액 반환
// 입력: { academyId }
// 반환: { lots: [...] }
// ──────────────────────────────────────────────────────────────────
exports.getAcademyPointLots = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    if (request.auth?.token?.email !== 'audtls2g@gmail.com') {
      throw new HttpsError('permission-denied', '관리자 전용 기능입니다');
    }

    const { academyId } = request.data;
    if (!academyId) throw new HttpsError('invalid-argument', 'academyId 필수');
    _validateAcademyId(academyId);

    const snap = await db.ref(`aiCredits/${academyId}/lots`).get();
    if (!snap.exists()) return { lots: [] };

    const now = Date.now();
    const lots = Object.entries(snap.val()).map(([lotId, l]) => {
      const daysSincePurchase = Math.floor((now - (l.purchasedAt || 0)) / 86400000);
      const isUnused  = l.remaining === l.total && !l.revokedAt;
      const isExpired = (l.expiresAt || 0) <= now;
      const isRevoked = !!l.revokedAt;

      // 참고 환불액: 7일(밀리초 기준) 이내 + 미사용 → 전액 / 7일 초과 + 미사용 + 만료 전 → 90% / 그 외 → 0
      // 보너스 포인트는 환불액 계산에 포함하지 않음 (결제액 기준으로만 계산)
      const within7days = (now - (l.purchasedAt || 0)) <= 7 * 24 * 3600 * 1000;
      let refundAmount = 0;
      if (!isRevoked && isUnused && !isExpired) {
        refundAmount = within7days ? l.amount : Math.floor(l.amount * 0.9);
      }

      return { lotId, ...l, daysSincePurchase, isUnused, isExpired, isRevoked, refundAmount };
    });

    return { lots };
  },
);

// ──────────────────────────────────────────────────────────────────
// revokePointLot  (Callable — 관리자 전용)
// lot 회수: remaining → 0, revokedAt·회수 전 잔여·memo 기록. 멱등.
// 입력: { academyId, lotId, memo? }
// 반환: { ok: true, alreadyRevoked?: true }
// ──────────────────────────────────────────────────────────────────
exports.revokePointLot = onCall(
  { region: 'asia-northeast3' },
  async (request) => {
    if (request.auth?.token?.email !== 'audtls2g@gmail.com') {
      throw new HttpsError('permission-denied', '관리자 전용 기능입니다');
    }

    const { academyId, lotId, memo } = request.data;
    if (!academyId || !lotId) throw new HttpsError('invalid-argument', 'academyId, lotId 필수');
    _validateAcademyId(academyId);

    const lotRef = db.ref(`aiCredits/${academyId}/lots/${lotId}`);
    const snap = await lotRef.get();
    if (!snap.exists()) throw new HttpsError('not-found', 'lot을 찾을 수 없습니다');
    const lot = snap.val();

    if (lot.revokedAt) return { ok: true, alreadyRevoked: true };

    await lotRef.update({
      revokedAt:             Date.now(),
      remainingBeforeRevoke: lot.remaining,
      remaining:             0,
      revokeMemo:            memo || '',
    });

    return { ok: true };
  },
);

// ─────────────────────────────────────────────────────────────
// reportExpiredConsults
//   매일 04:30 KST — 미등록 상담 만료 기록을 보고만 한다 (삭제 없음)
//   대상 도장: 태사랑태권도 + 시험 도장
// ─────────────────────────────────────────────────────────────
const { classifyConsultRecords } = require('./consult_purge');

const CONSULT_PURGE_TARGET_IDS = ['ac_mq2avp88kwmd', 'ac_mv65z0ih4o10'];

exports.reportExpiredConsults = onSchedule(
  { schedule: '30 4 * * *', timeZone: 'Asia/Seoul', region: 'asia-northeast3' },
  async () => {
    console.log('[보고만 함, 삭제 안 함] reportExpiredConsults 시작');
    const now = new Date();

    for (const academyId of CONSULT_PURGE_TARGET_IDS) {
      try {
        const snap = await db.ref(`/academies/${academyId}/consult/records`).get();
        const records = snap.exists() ? snap.val() : {};
        const total = Object.keys(records).length;

        const { toDelete, skipped } = classifyConsultRecords(records, now);

        // 건너뜀 사유별 집계
        const skipSummary = {};
        for (const s of skipped) {
          skipSummary[s.reason] = (skipSummary[s.reason] || 0) + 1;
        }

        console.log(
          `[보고만 함, 삭제 안 함] 도장=${academyId} 전체=${total}건` +
          ` 삭제대상=${toDelete.length}건 건너뜀=${skipped.length}건`,
          { skipSummary },
        );

        // 삭제 대상 ID·savedAt·result만 출력 (개인정보 제외)
        for (const rec of toDelete) {
          console.log(
            `[보고만 함, 삭제 안 함][삭제대상] 도장=${academyId}` +
            ` id=${rec.id} savedAt=${rec.savedAt} result=${rec.result || '(빈값)'}`,
          );
        }

        // 확인 필요 항목도 ID·savedAt·result만 출력
        for (const rec of skipped.filter(s => s.reason.startsWith('확인 필요') || s.reason.startsWith('명단 추가'))) {
          console.log(
            `[보고만 함, 삭제 안 함][확인필요] 도장=${academyId}` +
            ` id=${rec.id} savedAt=${rec.savedAt} result=${rec.result ?? '(없음)'} reason=${rec.reason}`,
          );
        }
      } catch (err) {
        console.error(`[reportExpiredConsults] 도장=${academyId} 오류:`, err.message);
      }
    }

    console.log('[보고만 함, 삭제 안 함] reportExpiredConsults 완료');
  },
);
