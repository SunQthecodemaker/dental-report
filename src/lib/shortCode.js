import { supabase } from './supabase'

// 환자에게 보내는 짧은 링크용 코드 (r.primes.co.kr/<코드>).
// 헷갈리는 문자(0 O 1 l I)는 뺀다 → 57자.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
const CODE_LENGTH = 6
const MAX_TRIES = 5

export const SHORT_LINK_BASE = 'https://r.primes.co.kr'

export function generateShortCode(length = CODE_LENGTH) {
  // 치우침 없이 뽑기: 256 을 57 로 나눈 나머지 구간(228 이상)은 버린다.
  const limit = 256 - (256 % ALPHABET.length)
  let out = ''
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2))
    for (const b of bytes) {
      if (b >= limit) continue
      out += ALPHABET[b % ALPHABET.length]
      if (out.length === length) break
    }
  }
  return out
}

/**
 * 진단서에 short_code 가 있으면 그대로, 없으면 새로 만들어 저장하고 돌려준다.
 * unique 충돌(23505)이면 다른 코드로 다시 시도한다.
 */
export async function ensureShortCode(reportId) {
  const { data: cur, error: readErr } = await supabase
    .from('dental_reports').select('short_code').eq('id', reportId).single()
  if (readErr) throw readErr
  if (cur?.short_code) return cur.short_code

  for (let i = 0; i < MAX_TRIES; i++) {
    const code = generateShortCode()
    const { data, error } = await supabase
      .from('dental_reports')
      .update({ short_code: code })
      .eq('id', reportId)
      .is('short_code', null)
      .select('short_code')
    if (error) {
      if (error.code === '23505') continue
      throw error
    }
    if (data?.length) return data[0].short_code
    // 그 사이 다른 PC 가 먼저 넣었으면 그 코드를 쓴다.
    const { data: again, error: againErr } = await supabase
      .from('dental_reports').select('short_code').eq('id', reportId).single()
    if (againErr) throw againErr
    if (again?.short_code) return again.short_code
  }
  throw new Error('짧은 링크 코드를 만들지 못했습니다. 다시 시도해 주세요.')
}

export function shortLink(code) {
  return `${SHORT_LINK_BASE}/${code}`
}

/** short_code → 진단서 id. 없으면 null. */
export async function resolveShortCode(code) {
  // 환자(로그인 없음)도 쓰므로 표 대신 함수로 — 코드에 맞는 id 하나만 돌려준다
  const { data, error } = await supabase.rpc('resolve_short_code', { p_code: code })
  if (error) throw error
  return data || null
}
