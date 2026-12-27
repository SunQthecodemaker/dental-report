// 모바일진단서 — 덴트웹 환자 찾기 본진 연결 프로그램 (2026-12-27).
//
// 본진(병원 LAN 의 NAS 컨테이너)에서 상주한다.
// 1) 5분마다 Edge Function dentweb-lookup 에 heartbeat → 함수가 본진의 공인 IP(=병원 IP)를 기억해
//    병원 밖에서 온 찾기 요청을 막는다.
// 2) 표 dentweb_lookups 의 INSERT(kind=search)를 Realtime 으로 받아, 병원 서버 ortho-calc 의
//    읽기 전용 /api/search 로 찾고 결과를 그 행에 적는다 (함수가 읽고 바로 지운다).
// 환자 정보는 로그·파일에 남기지 않는다 (건수만).
// 실행: SUPABASE_SECRET=... node bridge.js   (start.sh 가 보관소에서 읽어 넣는다)

import { createClient } from '@supabase/supabase-js'

const URL_ = process.env.SUPABASE_URL || 'https://chnqtrmlglqdmzqwsazm.supabase.co'
const SECRET = process.env.SUPABASE_SECRET
const DW_API = process.env.DW_API || 'http://192.168.0.189:8767/api/search'
const HEARTBEAT_MS = 5 * 60_000
if (!SECRET || !SECRET.startsWith('sb_secret_')) { console.error('SUPABASE_SECRET 없음'); process.exit(1) }

const db = createClient(URL_, SECRET, { auth: { persistSession: false } })
const log = (...a) => console.log(new Date().toISOString(), ...a)

async function heartbeat() {
  // Realtime 이 붙어 있을 때만 「살아 있음」을 알린다 — 끊겨 있으면 화면이 12분 안에 「연결 안 됨」으로 바로 안내
  if (!channel || channel.state !== 'joined') return
  try {
    const r = await fetch(`${URL_}/functions/v1/dentweb-lookup`, {
      method: 'POST',
      headers: { apikey: SECRET, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'heartbeat' }),
      signal: AbortSignal.timeout(15_000),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) log('heartbeat 실패', r.status, j.error || '')
  } catch (e) { log('heartbeat 오류', e.message) }
}

// 덴트웹 생년월일 YYYYMMDD → 그대로, 이름·차트번호·성별·담당의·최근 내원만 넘긴다
function shape(p) {
  return {
    chart: String(p.chart || ''), name: String(p.name || ''), birth: String(p.birth || ''),
    sex: p.sex || '', doctor: String(p.doctor || ''), lastVisit: String(p.lastVisit || ''),
  }
}

async function handle(row) {
  if (!row || row.kind !== 'search' || row.status !== 'pending') return
  // 먼저 잡은 쪽만 처리 (재연결 중복 수신 대비)
  const { data: claimed, error: claimErr } = await db.from('dentweb_lookups')
    .update({ status: 'working' }).eq('id', row.id).eq('status', 'pending').select('id, query')
  if (claimErr) { log('선점 실패', claimErr.message); return }
  if (!claimed || !claimed.length) return
  const q = claimed[0].query
  let patch
  try {
    const r = await fetch(`${DW_API}?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(6_000) })
    const j = await r.json().catch(() => null)
    if (!r.ok) throw new Error((j && j.error) || `덴트웹 서버 ${r.status}`)
    if (!j || !Array.isArray(j.patients)) throw new Error('덴트웹 서버 응답 형식 이상')
    const patients = j.patients.map(shape)
    patch = { status: 'done', result: { patients }, done_at: new Date().toISOString() }
    log(`search n=${patients.length}`)
  } catch (e) {
    patch = { status: 'error', error: `덴트웹 서버에 닿지 못했습니다 (${e.name === 'TimeoutError' ? '시간 초과' : '연결 오류'})`, done_at: new Date().toISOString() }
    log('search 오류', e.message)
  }
  const { error: upErr } = await db.from('dentweb_lookups').update(patch).eq('id', row.id)
  if (upErr) log('결과 기록 실패', upErr.message)
}

// 끊겨 있던 동안 들어온 요청(아직 pending, 함수가 기다리는 30초 안)을 다시 처리
async function sweepPending() {
  const { data, error } = await db.from('dentweb_lookups').select('id, kind, status')
    .eq('kind', 'search').eq('status', 'pending')
    .gt('created_at', new Date(Date.now() - 30_000).toISOString())
  if (error) { log('미처리 확인 실패', error.message); return }
  for (const row of data || []) handle(row).catch(e => log('처리 오류', e.message))
}

let channel = null
let retryTimer = null
async function subscribe() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  if (channel) { const old = channel; channel = null; await db.removeChannel(old).catch(() => {}) }
  const ch = db.channel('dentweb-lookups')
  channel = ch
  ch
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'dentweb_lookups', filter: 'kind=eq.search' },
      (p) => { handle(p.new).catch(e => log('처리 오류', e.message)) })
    .subscribe((status, err) => {
      if (ch !== channel) return // 이미 갈아 끼운 옛 채널
      log('realtime', status, err ? err.message : '')
      if (status === 'SUBSCRIBED') { sweepPending(); heartbeat() }
      if ((status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') && !retryTimer) {
        retryTimer = setTimeout(() => { retryTimer = null; if (!channel || channel.state !== 'joined') subscribe() }, 10_000)
      }
    })
}

subscribe()
setInterval(() => {
  heartbeat()
  if (!channel || channel.state !== 'joined') { log('realtime 끊김 → 다시 구독'); subscribe() }
}, HEARTBEAT_MS)
log('시작')
