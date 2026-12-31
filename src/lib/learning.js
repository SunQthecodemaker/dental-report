import { supabase } from './supabase'

/**
 * 학습 시스템 — 자연어 사고 룰(ai_instructions) + 매 저장 누적 로그(edit_learning_logs)
 */

// ───────────────────────────────────────────
// 자연어 사고 룰 (clinic_settings.ai_instructions)
// buildComposePrompt 시스템 프롬프트에 박힘
// ───────────────────────────────────────────

export async function loadAiInstructions() {
  const { data, error } = await supabase
    .from('clinic_settings')
    .select('value')
    .eq('id', 'ai_instructions')
    .maybeSingle()
  if (error) {
    console.warn('loadAiInstructions failed:', error.message)
    return []
  }
  return (data?.value?.items || []).filter(Boolean)
}

export async function saveAiInstructions(items) {
  const value = { items: (items || []).filter(Boolean) }
  // upsert: id 가 PK 가 아닐 수 있으므로 (clinic_settings 의 다른 사용처도 update 방식) update 우선
  const { data: existing } = await supabase
    .from('clinic_settings')
    .select('id')
    .eq('id', 'ai_instructions')
    .maybeSingle()
  if (existing) {
    const { error } = await supabase
      .from('clinic_settings')
      .update({ value, updated_at: new Date().toISOString() })
      .eq('id', 'ai_instructions')
    if (error) throw error
  } else {
    const { error } = await supabase
      .from('clinic_settings')
      .insert({ id: 'ai_instructions', value })
    if (error) throw error
  }
}

// ───────────────────────────────────────────
// 매 저장 학습 로그 (edit_learning_logs)
// ───────────────────────────────────────────

function stripHtml(html) {
  if (!html || typeof html !== 'string') return ''
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

function normalize(s) {
  return (s || '').replace(/\s+/g, ' ').trim()
}

/**
 * h2 섹션 단위로 본문을 쪼개 비교.
 * 출력: [{ section, draft, edited, kind }]
 *   kind: 'changed' | 'added' | 'removed' | 'unchanged'
 */
export function extractDiffSegments(draftHtml, editedHtml) {
  const parse = (html) => {
    const sections = {}
    if (!html) return sections
    try {
      const parser = new DOMParser()
      const doc = parser.parseFromString(`<div id="root">${html}</div>`, 'text/html')
      const root = doc.getElementById('root')
      if (!root) return sections
      let curTitle = '__PREAMBLE__'
      let curParts = []
      const push = () => {
        if (!sections[curTitle]) sections[curTitle] = ''
        sections[curTitle] += curParts.join('')
      }
      for (const node of Array.from(root.childNodes)) {
        if (node.nodeType === 1 && node.tagName === 'H2') {
          push()
          curTitle = (node.textContent || '').trim() || '__UNTITLED__'
          curParts = []
        } else if (node.nodeType === 1) {
          curParts.push(node.outerHTML)
        } else if (node.nodeType === 3) {
          curParts.push(node.textContent || '')
        }
      }
      push()
      return sections
    } catch {
      return sections
    }
  }

  const a = parse(draftHtml)
  const b = parse(editedHtml)
  const allTitles = new Set([...Object.keys(a), ...Object.keys(b)])
  const out = []
  for (const title of allTitles) {
    const draft = stripHtml(a[title] || '')
    const edited = stripHtml(b[title] || '')
    let kind = 'unchanged'
    if (!draft && edited) kind = 'added'
    else if (draft && !edited) kind = 'removed'
    else if (normalize(draft) !== normalize(edited)) kind = 'changed'
    else continue // unchanged 는 저장 안 함 (용량 절약)
    out.push({ section: title, draft, edited, kind })
  }
  return out
}

/**
 * 매 저장 호출. draft 와 edited 가 같으면 저장 안 함.
 * 실패해도 사용자 경험에 영향 X (백그라운드).
 */
export async function saveEditLearningLog({ reportId, clinicalForm, staffForm, draftBody, editedBody }) {
  try {
    if (!draftBody || !editedBody) return
    const diff = extractDiffSegments(draftBody, editedBody)
    if (diff.length === 0) return // 변경 없음

    const { error } = await supabase.from('edit_learning_logs').insert({
      report_id: reportId || null,
      clinical_form_snapshot: clinicalForm || null,
      staff_form_snapshot: staffForm || null,
      draft_body: draftBody,
      edited_body: editedBody,
      diff_segments: diff,
    })
    if (error) throw error
  } catch (err) {
    console.warn('saveEditLearningLog failed:', err.message)
  }
}

/**
 * 누적된 학습 로그 개수.
 */
export async function countLearningLogs() {
  const { count, error } = await supabase
    .from('edit_learning_logs')
    .select('*', { count: 'exact', head: true })
  if (error) {
    console.warn('countLearningLogs failed:', error.message)
    return 0
  }
  return count || 0
}

/**
 * 패턴 분석용으로 최근 N건 로딩.
 */
export async function loadRecentLearningLogs(limit = 50) {
  const { data, error } = await supabase
    .from('edit_learning_logs')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) {
    console.warn('loadRecentLearningLogs failed:', error.message)
    return []
  }
  return data || []
}

// ───────────────────────────────────────────
// 패턴 분석 프롬프트 빌더 — VPS 워커에 전달
// ───────────────────────────────────────────

function summarizeClinicalForm(cf) {
  if (!cf) return '(입력 없음)'
  const parts = []
  if (cf.summary?.combined) {
    parts.push(cf.summary.combined.slice(0, 800))
  } else {
    if (cf.summary?.skeletal) parts.push(`[골격] ${cf.summary.skeletal}`)
    if (cf.summary?.dental) parts.push(`[치성] ${cf.summary.dental}`)
    if (cf.summary?.etc) parts.push(`[기타] ${cf.summary.etc}`)
    if (cf.summary?.overall) parts.push(`[메모] ${cf.summary.overall}`)
    const plans = (cf.summary?.treatmentPlans || []).filter(Boolean)
    plans.forEach((p, i) => parts.push(`[계획#${i + 1}] ${p}`))
  }
  return parts.join('\n').slice(0, 1500) || '(입력 비어있음)'
}

function summarizeDiff(diffSegments) {
  if (!Array.isArray(diffSegments) || diffSegments.length === 0) return '(변경 없음)'
  return diffSegments
    .filter(d => d.kind !== 'unchanged')
    .map(d => {
      const head = `[${d.section}] (${d.kind})`
      const draft = (d.draft || '').slice(0, 500)
      const edited = (d.edited || '').slice(0, 500)
      return `${head}\n  AI 초안: ${draft}\n  사용자 수정: ${edited}`
    })
    .join('\n\n')
    .slice(0, 3000)
}

/**
 * 누적 학습 로그 N건 + 기존 자연어 룰 → Claude 에 보내는 프롬프트 생성.
 * 출력: { systemPrompt, userMessage }
 */
export function buildAnalyzePatternsPrompt(logs, existingInstructions = []) {
  const systemPrompt = `당신은 한국 치과 진단서 AI 의 사고 룰을 발견하는 분석가입니다.

상황:
- 매니저가 환자별로 진단/치료 계획을 입력하면 AI 가 진단서 본문을 작성함
- 사용자(원장·매니저)가 AI 초안을 수정해 최종 본문을 만듦
- 입력 + AI 초안 + 사용자 수정본 비교 데이터가 N건 누적됨

당신의 일:
- 누적 데이터에서 **사용자가 반복적으로 정정하는 패턴**을 발견
- 그 패턴을 다음 진단서 작성 시 AI 가 따라야 할 **자연어 사고 룰 후보**로 제안
- 룰은 짧고 명령형으로 ("~ 금지", "~만 사용", "~ 시 반드시 ~"), 한 문장
- 단순 단어 치환(예: "A → B") 같은 사전형 룰 ❌ — 사고·판단 룰만
- 사용자가 자주 수정한 경향이 명확할 때만 제안 (단발성 수정은 제외)

이미 적용된 사고 룰 목록을 받음 — **중복·유사한 룰은 제안 금지**, 기존 룰의 보강·정밀화는 가능

출력 형식 (JSON 한 덩어리만):
{
  "candidates": ["새 사고 룰 후보 1", "새 사고 룰 후보 2", ...],
  "summary": "이번 분석에서 발견한 핵심 경향 1~2문장"
}

룰은 0~5개. 의미 있는 패턴 못 찾으면 빈 배열.`

  const existingBlock = existingInstructions.length > 0
    ? existingInstructions.map((g, i) => `${i + 1}. ${g}`).join('\n')
    : '(없음)'

  const logsBlock = (logs || []).map((log, i) => {
    return `─── 사례 #${i + 1} (${log.created_at?.slice(0, 10) || '?'}) ───
[환자 입력 요약]
${summarizeClinicalForm({ summary: log.clinical_form_snapshot?.summary || log.clinical_form_snapshot })}

[AI 초안 ↔ 사용자 수정 차이]
${summarizeDiff(log.diff_segments)}`
  }).join('\n\n')

  const userMessage = `## 이미 적용 중인 사고 룰 (중복 제안 금지)
${existingBlock}

## 누적 수정 사례 (${logs.length}건)
${logsBlock}

위 데이터에서 발견되는 사용자의 반복적 정정 패턴을 분석하고, 새 사고 룰 후보를 JSON 으로 반환하시오.`

  return { systemPrompt, userMessage }
}



// ───────────────────────────────────────────
// 상담자 수정 사례 → 본문 작성 프롬프트에 자동 첨부 (2026-12-11)
//
// 규칙을 새로 만들지 않고, 상담자가 최근 실제로 고친 문장 쌍(AI 초안 → 수정본)을
// 매 작성 때 그대로 보여 준다. 저장할 때마다 쌓이므로 따로 「분석」을 돌리지 않아도
// 다음 글부터 반영된다.
//   - 사진(figure·figcaption·img)은 빼고 비교 (캡션 글자는 수정이 아님)
//   - 상담자가 새로 「덧붙인」 문장은 넣지 않는다 — 상담 현장에서만 아는 내용이라
//     따라 하면 입력에 없는 사실을 지어내게 된다. 「고친 것」과 「지운 것」만 쓴다.
//   - 고친 문장이라도 부위·치아·치료 낱말이 새로 생긴 쌍은 뺀다 (사실을 보탠 수정)
//   - 표준 4섹션만 비교한다 (제목이 바뀐 섹션은 삭제로 오인하지 않게 건너뜀)
//   - 리포트마다 가장 늦은 저장본만 쓴다 (중간 저장 중복 방지)
//   - 종합 안내를 새로 쓴 경우는 「삭제」가 아니라 고쳐 쓴 단락 그대로 보여 준다.
//     맞춤 안내(personalNote)에서 옮긴 글이거나, 새 사실을 보태지 않은 글만 쓴다.
//   - 여러 계획 중 일부를 지운 것은 환자가 고른 결과이지 문체 수정이 아니므로 뺀다.
// ───────────────────────────────────────────

const EXAMPLE_REPORTS = 15      // 최근 리포트 몇 개에서 뽑을지
const EXAMPLE_FETCH_ROWS = 120   // 리포트별 최신본을 고르기 위해 읽을 로그 행 수
const EXAMPLE_MAX_PAIRS = 40    // 프롬프트에 넣을 최대 문장 쌍
const EXAMPLE_MAX_CHARS = 6000  // 블록 전체 글자 상한 (머리말 포함)
const SUMMARY_MAX = 6           // 종합 안내를 새로 쓴 사례는 드물어서 더 오래된 리포트까지 따로 모은다
const SUMMARY_MAX_CHARS = 5000  // 종합 안내 사례의 글자 상한 (위 상한과 별도)
const EXAMPLE_TIMEOUT_MS = 5000 // 사례 조회가 늦으면 사례 없이 작성
const SENT_MAX = 220            // 문장 하나 최대 글자
const STD_SECTIONS = ['구외 소견', '구내 소견', '치료 계획', '종합 안내']

// 사실을 보탰는지 가리는 낱말 (부위·치아·치료·숫자)
const FACT_WORDS = /오른쪽|왼쪽|위턱|아래턱|앞니|송곳니|작은\s?어금니|큰\s?어금니|어금니|사랑니|유치|발치|임플란트|수술|스크류|장치|보철|크라운|\d{2,}/g

/** 본문 HTML → Map(표준 섹션 → [문장…]) (사진 제외, 문단·목록·줄바꿈 경계 유지) */
function sentencesBySection(html) {
  const out = new Map()
  if (!html || typeof DOMParser === 'undefined') return out
  const doc = new DOMParser().parseFromString(`<div id="root">${html}</div>`, 'text/html')
  const root = doc.getElementById('root')
  if (!root) return out
  root.querySelectorAll('figure, figcaption, img').forEach(n => n.remove())
  root.querySelectorAll('br').forEach(n => n.replaceWith('\n'))
  let title = null
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === 1 && node.tagName === 'H2') {
      const t = (node.textContent || '').replace(/\s+/g, ' ').trim()
      title = STD_SECTIONS.includes(t) ? t : null
      continue
    }
    if (!title) continue
    const blocks = node.nodeType === 1 && node.matches('ul,ol')
      ? Array.from(node.querySelectorAll(':scope > li'))
      : [node]
    for (const b of blocks) {
      for (const line of (b.textContent || '').split('\n')) {
        const text = normalize(line)
        if (!text) continue
        const sents = text.split(/(?<=[.?!])\s+/).map(s => s.trim()).filter(Boolean)
        if (!out.has(title)) out.set(title, [])
        out.get(title).push(...sents)
      }
    }
  }
  return out
}

function bigrams(s) {
  const t = (s || '').replace(/\s+/g, '')
  const set = new Set()
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2))
  return set
}

function similarity(a, b) {
  const A = bigrams(a), B = bigrams(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const x of A) if (B.has(x)) hit++
  return (2 * hit) / (A.size + B.size)
}

/** a 에서 b 에 있는 문장을 등장 횟수만큼 지운 나머지 (중복 문장 대응) */
function multisetMinus(a, b) {
  const count = new Map()
  for (const s of b) count.set(s, (count.get(s) || 0) + 1)
  const rest = []
  for (const s of a) {
    const c = count.get(s) || 0
    if (c > 0) count.set(s, c - 1)
    else rest.push(s)
  }
  return rest
}

const factSet = (s) => new Set((s.match(FACT_WORDS) || []).map(w => w.replace(/\s/g, '')))
const addsFacts = (draft, edited) => {
  const d = factSet(draft)
  for (const w of factSet(edited)) if (!d.has(w)) return true
  return false
}
const bare = (s) => s.replace(/[\s.,·]/g, '')
const clip = (s) => (s.length > SENT_MAX ? s.slice(0, SENT_MAX) + '…' : s)

const PLAN_HEAD = /^계획\s*\[?\d*\]?\s*[:：]/
const PARA_MAX = 500            // 단락 교체 사례 한쪽의 최대 글자
const clipPara = (s) => (s.length > PARA_MAX ? s.slice(0, PARA_MAX) + '…' : s)

/**
 * 초안·수정본 → [{ section, kind:'changed'|'removed'|'replaced'|'sectionRemoved', draft, edited }]
 * personalNote 를 주면 종합 안내가 그 문장들로 교체됐는지도 본다.
 */
export function extractEditedSentencePairs(draftHtml, editedHtml, personalNote = '') {
  let a, b
  try {
    a = sentencesBySection(draftHtml)
    b = sentencesBySection(editedHtml)
  } catch {
    return []
  }
  const pairs = []
  const editedAll = new Set([...b.values()].flat())
  const noteS = normalize(personalNote).split(/(?<=[.?!])\s+/).filter(Boolean)
  for (const section of STD_SECTIONS) {
    const draftS = a.get(section) || []
    // 수정본에서 섹션이 통째로 사라졌으면 「섹션 삭제」 한 줄로만 (문장별 삭제로 늘어놓지 않음)
    if (!b.has(section)) {
      // 제목만 풀려 문장이 다른 섹션에 붙어 있으면 삭제가 아니다
      if (draftS.some(s => editedAll.has(s))) continue
      if (draftS.length) pairs.push({ section, kind: 'sectionRemoved', draft: '', edited: '' })
      continue
    }
    const editS = b.get(section)
    const removed = multisetMinus(draftS, editS)
    const added = multisetMinus(editS, draftS)
    // 종합 안내에서 두 문장 이상 새로 썼으면 「삭제」가 아니라 단락을 고쳐 쓴 것
    if (section === '종합 안내' && removed.length && added.length >= 2) {
      const fromNote = added.every(e => noteS.some(n => similarity(n, e) >= 0.8))
      const before = draftS.join(' '), after = editS.join(' ')
      // 상담자가 직접 쓴 글에 새 사실이 섞였으면 사례로 쓰지 않는다
      if (fromNote || !addsFacts([...b.values()].flat().filter(s => !added.includes(s)).concat(draftS).join(' '), after)) {
        pairs.push({ section, kind: 'replaced', draft: clipPara(before), edited: clipPara(after) })
      }
      continue
    }
    const planCount = (list) => list.filter(s => PLAN_HEAD.test(s)).length
    const plansDropped = section === '치료 계획' && planCount(draftS) > planCount(editS)
    const used = new Set()
    for (const d of removed) {
      if (plansDropped && PLAN_HEAD.test(d)) continue
      let best = -1, bestScore = 0, second = 0
      added.forEach((e, i) => {
        if (used.has(i)) return
        const sc = similarity(d, e)
        if (sc > bestScore) { second = bestScore; bestScore = sc; best = i }
        else if (sc > second) second = sc
      })
      if (best >= 0 && bestScore >= 0.35) {
        used.add(best)
        const e = added[best]
        if (bare(d) === bare(e)) continue           // 띄어쓰기·문장부호만 다름
        if (bestScore - second < 0.1) continue        // 짝이 애매함
        if (addsFacts(d, e)) continue                 // 부위·치아·치료 낱말을 보탠 수정
        pairs.push({ section, kind: 'changed', draft: clip(d), edited: clip(e) })
      } else if (!plansDropped) {
        pairs.push({ section, kind: 'removed', draft: clip(d), edited: '' })
      }
    }
  }
  return pairs
}

const withTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r(null), ms))])

/**
 * 본문 작성 프롬프트에 붙일 「상담자 수정 사례」 블록. 실패·지연 시 빈 문자열 (작성은 계속).
 */
export async function buildEditExamplesBlock() {
  try {
    const res = await withTimeout(
      supabase
        .from('edit_learning_logs')
        .select('id, report_id, created_at, draft_body, edited_body, report:dental_reports(note:sections->>personalNote)')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(EXAMPLE_FETCH_ROWS),
      EXAMPLE_TIMEOUT_MS,
    )
    if (!res || res.error || !res.data) return ''

    const seen = new Set()
    const latest = []
    for (const row of res.data) {
      const key = row.report_id || row.id
      if (seen.has(key)) continue
      seen.add(key)
      latest.push(row)
    }

    const header = `\n\n═══════════════════════════════════
**✍️ 상담자 수정 사례 (최근 저장분에서 자동으로 뽑음)**
═══════════════════════════════════
이 치과 상담자가 AI 초안을 이렇게 고치거나 지워서 저장했습니다.
- 같은 종류의 문장을 쓸 때는 **처음부터 수정 쪽처럼** 쓰고, 상담자가 반복해서 지우는 종류의 문장은 쓰지 마시오. 용어 선택·표현 방식·무엇을 넣고 뺄지를 여기서 배우시오.
- ⛔ 사례는 **다른 환자** 것입니다. 사례 속 치아·부위·진단·치료 내용은 이번 환자와 무관하니 한 단어도 가져오지 마시오. 환자 사실은 오직 이번 입력에서만.
- 사례와 위 지침이 부딪히면: 환각 금지(입력에 없는 사실 추가 금지)는 위 지침을 따르고, 표현·용어·문장을 넣을지 뺄지는 사례를 따르시오.

`
    const lines = []
    let chars = header.length
    outer:
    for (const row of latest.slice(0, EXAMPLE_REPORTS)) {
      for (const p of extractEditedSentencePairs(row.draft_body, row.edited_body, row.report?.note)) {
        if (p.kind === 'replaced') continue // 아래에서 따로 모은다
        const line = p.kind === 'changed'
          ? `- (${p.section}) 초안: ${p.draft}\n  → 수정: ${p.edited}`
          : p.kind === 'removed'
            ? `- (${p.section}) 초안: ${p.draft}\n  → (삭제함)`
            : `- (${p.section}) 섹션 전체를 삭제함`
        if (chars + line.length + 1 > EXAMPLE_MAX_CHARS || lines.length >= EXAMPLE_MAX_PAIRS) break outer
        lines.push(line)
        chars += line.length + 1
      }
    }
    let summaries = 0, summaryChars = 0
    for (const row of latest) {
      if (summaries >= SUMMARY_MAX) break
      const p = extractEditedSentencePairs(row.draft_body, row.edited_body, row.report?.note).find(x => x.kind === 'replaced')
      if (!p) continue
      const line = `- (${p.section}) 단락을 고쳐 씀. 초안: ${p.draft}\n  → 수정: ${p.edited}`
      if (summaryChars + line.length > SUMMARY_MAX_CHARS) break
      lines.push(line)
      summaries++
      summaryChars += line.length
    }
    if (lines.length === 0) return ''
    return header + lines.join('\n')
  } catch {
    return ''
  }
}
