// 덴트웹 환자 찾기 — Edge Function dentweb-lookup 경유 (병원 안 PC 에서만 됨).
// 구조 설명 = supabase/functions/dentweb-lookup/index.ts 첫머리.

const FN_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/dentweb-lookup`
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY

/** 이름(2글자 이상) 또는 덴트웹 차트번호로 찾기 → [{chart,name,birth(YYYYMMDD),sex,doctor,lastVisit}] */
export async function searchDentweb(q) {
  let res
  try {
    res = await fetch(FN_URL, {
      method: 'POST',
      // 새 publishable 키는 JWT 가 아니라 apikey 헤더로만 보낸다
      headers: { apikey: KEY, 'content-type': 'application/json' },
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
