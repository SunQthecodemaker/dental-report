// 환자 사진 보관함(비공개) 주소 바꾸기 — DB 에는 늘 기본 주소(/object/public/…)를 저장하고,
// 화면에 보일 때만 기한 있는 서명 주소로 바꾼다. 읽기·저장이 모두 지나가는 fetch 한 곳에서 처리한다.
const BUCKET = 'dental-reports'
const ONE_ROW = /\/dental_reports\?.*\b(chart_number|id)=eq\./
const SIGN_SEC = 2 * 24 * 3600
const KEEP_MS = 24 * 3600 * 1000   // 이만큼 이상 남은 주소는 다시 쓴다(브라우저 저장본 재사용 → 전송량 절약)
export const CACHE_KEY = 'dr-photo-urls'
const SIGNED_RE = new RegExp(`https://[^"'\\s\\\\<>]+?/storage/v1/object/sign/${BUCKET}/([^?"'\\s\\\\<>]+)\\?token=[\\w.-]+`, 'g')
const PUBLIC_RE = new RegExp(`https://[^"'\\s\\\\<>]+?/storage/v1/object/public/${BUCKET}/([^?"'\\s\\\\<>]+)`, 'g')

const readCache = () => { try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || {} } catch { return {} } }

/** 사진 경로들 → { 경로: 서명 주소 } */
export async function signPaths(client, paths) {
  const now = Date.now()
  const cache = Object.fromEntries(Object.entries(readCache()).filter(([, v]) => v[1] - now > KEEP_MS))
  const need = paths.filter(p => !cache[p])
  if (need.length) {
    const { data } = await client.storage.from(BUCKET).createSignedUrls(need, SIGN_SEC)
    for (const d of data || []) if (d.signedUrl && d.path) cache[d.path] = [d.signedUrl, now + SIGN_SEC * 1000]
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)) } catch { /* 저장 공간 없음 — 다음에 다시 만든다 */ }
  }
  return Object.fromEntries(paths.filter(p => cache[p]).map(p => [p, cache[p][0]]))
}

/** 글 안의 환자 사진 주소를 주어진 표대로 바꾼다 */
export const replacePhotos = (text, map) => text.replace(PUBLIC_RE, (all, p) => map[p] || all)
export const photoPaths = (text) => [...new Set([...text.matchAll(PUBLIC_RE)].map(m => m[1]))]

/** 공개해도 되는 사진(유사 케이스·장점 카드)은 따로 둔 공개 보관함에서 본다 */
const toLibrary = (text) => text.replaceAll('/object/public/dental-reports/library/', '/object/public/dental-library/library/')

export function makePhotoFetch(base, getClient) {
  return async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    if (!url.startsWith(`${base}/rest/v1/`)) return fetch(input, init)
    if (typeof init.body === 'string' && init.body.includes('/object/sign/')) {
      init = { ...init, body: init.body.replace(SIGNED_RE, `${base}/storage/v1/object/public/${BUCKET}/$1`) }
    }
    const res = await fetch(input, init)
    if (!res.ok || res.status === 204) return res
    let text = await res.text()
    if (text.includes(`/object/public/${BUCKET}/`)) {
      text = toLibrary(text)
      // 환자 한 명을 열거나 저장할 때만 서명한다(목록 200건에는 안 함)
      if (ONE_ROW.test(url)) {
        const paths = photoPaths(text)
        if (paths.length) text = replacePhotos(text, await signPaths(getClient(), paths).catch(() => ({})))
      }
    }
    const headers = new Headers(res.headers)
    headers.delete('content-encoding'); headers.delete('content-length')
    return new Response(text, { status: res.status, statusText: res.statusText, headers })
  }
}
