import { supabase } from './supabase'
// 덴트웹 환자 찾기.
//
// 1순위 = 병원 서버에 직접 (2026-12-27~): 브라우저 → http://192.168.0.189:8767/api/search (ortho-calc, 읽기 전용, 내부망만).
//   https 화면에서 내부망 http 로 가는 요청은 크롬의 「로컬 네트워크 접근」 허용(PC 마다 처음 한 번)이 있어야 열린다.
//   환자 정보가 병원 밖으로 나가지 않는다.
// 2순위 = 클라우드 경유 (직접이 안 될 때만): Edge Function dentweb-lookup → 본진 → 같은 병원 서버.
//   구조 설명 = supabase/functions/dentweb-lookup/index.ts 첫머리. 직접 연결이 실제 PC 에서 확인되면 없앤다.

const DIRECT_URL = 'http://192.168.0.189:8767/api/search'
const FN_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/dentweb-lookup`
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY

let directFailedAt = 0 // 직접 연결이 막힌 시각 — 10분 동안은 바로 2순위로 (병원 밖에서 매번 기다리지 않게)

/** 크롬 「로컬 네트워크 접근」 권한 상태: 'granted' | 'prompt' | 'denied' | 'unknown' */
async function localNetworkPermission() {
  for (const name of ['local-network-access', 'local-network']) {
    try {
      const st = await navigator.permissions.query({ name })
      return st.state
    } catch { /* 이 이름을 모르는 브라우저 */ }
  }
  return 'unknown'
}

function shape(p) {
  return {
    chart: String(p.chart || ''), name: String(p.name || ''), birth: String(p.birth || ''),
    sex: p.sex || '', doctor: String(p.doctor || ''), lastVisit: String(p.lastVisit || ''),
  }
}

async function searchDirect(q, onPrompt) {
  const perm = await localNetworkPermission()
  if (perm === 'denied') throw new Error('denied')
  if (perm === 'prompt' && onPrompt) onPrompt()
  // 허용 창이 떠 있으면 사람이 누를 때까지 기다려야 하므로 넉넉히
  const wait = perm === 'prompt' ? 60000 : perm === 'granted' ? 6000 : 10000
  const res = await fetch(`${DIRECT_URL}?q=${encodeURIComponent(q)}`, {
    cache: 'no-store',
    targetAddressSpace: 'local', // 크롬: 내부망 http 요청임을 밝혀 혼합 콘텐츠 차단 대신 허용 창으로
    signal: AbortSignal.timeout(wait),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok || !body || !Array.isArray(body.patients)) throw new Error((body && body.error) || `병원 서버 ${res.status}`)
  return body.patients.map(shape)
}

async function searchCloud(q) {
  // 함수가 허락된 직원 로그인인지 확인한다 — 로그인 토큰을 Authorization 에 싣는다
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('로그인이 필요합니다. 다시 로그인해 주세요.')
  let res
  try {
    res = await fetch(FN_URL, {
      method: 'POST',
      // 새 publishable 키는 JWT 가 아니라 apikey 헤더로만 보낸다
      headers: { apikey: KEY, authorization: `Bearer ${session.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'search', q }),
      signal: AbortSignal.timeout(15000),
    })
  } catch {
    throw new Error('덴트웹 찾기 서버에 닿지 못했습니다. 직접 입력해 주세요.')
  }
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `덴트웹 찾기 실패 (${res.status})`)
  return Array.isArray(body.patients) ? body.patients : []
}

/**
 * 이름(2글자 이상) 또는 덴트웹 차트번호로 찾기.
 * → { patients: [{chart,name,birth(YYYYMMDD),sex,doctor,lastVisit}], via: 'direct' | 'cloud' }
 * onPrompt: 크롬 허용 창이 뜰 때 한 번 불린다 (화면 안내용)
 */
export async function searchDentweb(q, { onPrompt } = {}) {
  if (Date.now() - directFailedAt > 10 * 60_000) {
    try {
      return { patients: await searchDirect(q, onPrompt), via: 'direct' }
    } catch (e) {
      directFailedAt = Date.now()
      console.info('덴트웹 직접 연결 안 됨 → 클라우드 경유:', e?.message || e)
    }
  }
  return { patients: await searchCloud(q), via: 'cloud' }
}

/** YYYYMMDD → YYYY.MM.DD (모양이 다르면 그대로) */
export function fmtYmd(s) {
  const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})$/)
  return m ? `${m[1]}.${m[2]}.${m[3]}` : (s || '')
}

/** YYYYMMDD 생일 → 만 나이 (모르면 null) */
export function ageOf(birth) {
  const m = String(birth || '').match(/^(\d{4})(\d{2})(\d{2})$/)
  if (!m) return null
  const now = new Date()
  let age = now.getFullYear() - Number(m[1])
  if (now.getMonth() + 1 < Number(m[2]) || (now.getMonth() + 1 === Number(m[2]) && now.getDate() < Number(m[3]))) age--
  return age
}
