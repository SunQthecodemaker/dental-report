import { useEffect, useRef, useState, useMemo } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import StaffForm from '../components/StaffForm'
import ClinicalForm, { getEmptyClinicalForm, buildAutoSummary, buildCombinedSummary } from '../components/ClinicalForm'
import ContentEditor from '../components/ContentEditor'
import BrochurePreview from '../components/BrochurePreview'
import PhotoMarkerModal from '../components/PhotoMarkerModal'
import { serializeMarkings } from '../lib/markings'
import { loadStrengthCards, loadTreatmentCases, normalizeTags } from '../lib/library'
import { loadCasesFromSheet } from '../lib/caseSheet'
import CaseStrengthSelector from '../components/CaseStrengthSelector'
import { buildComposePrompt, postProcessComposeResult, getEmptyDraft, migrateToNewFormat, extractImagesBySection, reinsertImagesBySection, suggestTags } from '../lib/gemini'
import { runJobWithFallback } from '../lib/aiJobs'
import { saveEditLearningLog } from '../lib/learning'
import { signPaths } from '../lib/photoUrls'
import { supabase } from '../lib/supabase'
import { compressImage, IMAGE_CACHE_CONTROL } from '../lib/imageCompress'
import { loadClinicalFormConfig } from '../lib/formConfig'
import { getByChartNumber, updateReport, acquireLock, releaseLock, isOtherPcEditing, PROGRESS_STAGES } from '../lib/reports'
import { getStepStatuses, STATUS_TONE, deriveStage, maxStage } from '../lib/progress'
import { getPcLabel } from '../lib/session'
import { ensureShortCode, shortLink } from '../lib/shortCode'

const INITIAL_STAFF_FORM = {
  personality: [], anxiety: [], costReaction: [], interests: [],
  willingness: 3, understanding: 3,
  specialCircumstances: '', memo: '',
}

function timeAgo(date) {
  if (!date) return ''
  const diff = Math.floor((Date.now() - date.getTime()) / 1000)
  if (diff < 5) return '방금'
  if (diff < 60) return `${diff}초 전`
  const m = Math.floor(diff / 60)
  if (m < 60) return `${m}분 전`
  return `${Math.floor(m / 60)}시간 전`
}

export default function Editor() {
  const { chartNumber } = useParams()
  const navigate = useNavigate()

  const [report, setReport] = useState(null)
  const [loadError, setLoadError] = useState('')

  const [clinicalForm, setClinicalForm] = useState(getEmptyClinicalForm())
  const [clinicalPage, setClinicalPage] = useState(1)
  const [staffForm, setStaffForm] = useState(INITIAL_STAFF_FORM)
  const [refinedContent, setRefinedContent] = useState(null)
  const [editedContent, setEditedContent] = useState(null)
  const [photos, setPhotos] = useState([])
  const [step, setStep] = useState(1)

  // 본문 스크롤 영역 — 단계/탭이 바뀌면 맨 위로.
  // 안 그러면 이전 화면의 스크롤 위치가 남아, 긴 '진단' 탭 하단에서 '다음'을 누르면
  // 짧은 '치료 계획' 탭의 맨 아래(추가사항)부터 보여 정리 탭으로 건너뛴 것처럼 보인다.
  const contentRef = useRef(null)

  // 라이브러리(전체) + 선택된 id
  const [allCases, setAllCases] = useState([])
  const [allStrengths, setAllStrengths] = useState([])
  const [selectedCaseIds, setSelectedCaseIds] = useState([])
  const [selectedStrengthIds, setSelectedStrengthIds] = useState([])
  const [selectedCaseTags, setSelectedCaseTags] = useState([])
  const [selectedStrengthTags, setSelectedStrengthTags] = useState([])
  const [tagSuggestions, setTagSuggestions] = useState(null)  // { caseTags: [...], strengthTags: [...], at: ISO }
  const [isSuggestingTags, setIsSuggestingTags] = useState(false)

  const [isComposing, setIsComposing] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false)
  const [savedLink, setSavedLink] = useState(null)
  const [designerKey, setDesignerKey] = useState(0)  // 디자인하기 누를 때마다 증가 → 브로셔 강제 remount
  const [markerTarget, setMarkerTarget] = useState(null)  // { src, markings } or null
  const editorCommitRef = useRef(null)
  // 마킹 결과를 3단계 편집기 DOM 에도 반영하기 위한 통로 (안 하면 다음 편집 때 덮여 사라진다)
  const editorMarkPatchRef = useRef(null)

  const [saveState, setSaveState] = useState('idle')
  const [lastSavedAt, setLastSavedAt] = useState(null)

  // 진단/치료계획 폼 항목 설정 (Settings 에서 편집 가능)
  const [formConfig, setFormConfig] = useState(null)

  const hydratedRef = useRef(false)
  const saveTimerRef = useRef(null)

  useEffect(() => {
    let mounted = true
    setLoadError('')
    getByChartNumber(chartNumber).then(data => {
      if (!mounted) return
      if (!data) { setLoadError(`차트번호 "${chartNumber}" 환자를 찾을 수 없습니다.`); return }
      setReport(data)
      setClinicalForm(data.clinical_form || getEmptyClinicalForm())
      setStaffForm({ ...INITIAL_STAFF_FORM, ...(data.staff_form || {}) })
      if (data.sections && Object.keys(data.sections).length > 0) {
        const migrated = migrateToNewFormat(data.sections)
        // 왼쪽 "AI 초안" 패널과 학습 로그의 기준은 AI 원본(aiDraftBody)이다.
        // 예전엔 편집본을 그대로 초안으로도 썼기 때문에, 새로고침만 하면
        // 초안 == 편집본이 되어 diff 가 0 → 학습 기록이 한 건도 안 쌓였다.
        setRefinedContent({ ...migrated, body: migrated.aiDraftBody || migrated.body })
        setEditedContent(JSON.parse(JSON.stringify(migrated)))
      }
      setPhotos(data.photos || [])
      setSelectedCaseIds(Array.isArray(data.selected_case_ids) ? data.selected_case_ids : [])
      setSelectedStrengthIds(Array.isArray(data.selected_strength_ids) ? data.selected_strength_ids : [])
      setSelectedCaseTags(Array.isArray(data.selected_case_tags) ? data.selected_case_tags : [])
      setSelectedStrengthTags(Array.isArray(data.selected_strength_tags) ? data.selected_strength_tags : [])
      setTagSuggestions(data.tag_suggestions || null)
      hydratedRef.current = true
    }).catch(err => { if (mounted) setLoadError(err.message) })
    // 라이브러리 + 폼 설정 병렬 로드.
    // 케이스는 두 곳에서 온다 — 구글시트(홈페이지와 공용)와 설정 › 유사 케이스.
    // 시트를 거치지 않고 앱에서만 추가한 케이스도 골라야 해서 합친다.
    // ReportView 도 같은 순서로 합치므로(뒤가 이김) 고른 케이스가 진단서에서 그대로 풀린다.
    Promise.all([loadCasesFromSheet(), loadTreatmentCases(), loadStrengthCards()])
      .then(([sheetCases, ownCases, s]) => {
        if (!mounted) return
        const byId = new Map([...ownCases, ...sheetCases].map(c => [c.id, c]))
        setAllCases([...byId.values()])
        setAllStrengths(s)
      })
      .catch(() => {})
    loadClinicalFormConfig()
      .then((cfg) => { if (mounted) setFormConfig(cfg) })
      .catch(() => {})
    return () => { mounted = false }
  }, [chartNumber])

  // 단계 / 진단 탭 전환 시 본문을 맨 위로 되돌린다
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 })
  }, [step, clinicalPage])

  useEffect(() => {
    if (!report?.id) return
    acquireLock(report.id, `step${step}`).catch(() => {})
    const heartbeat = setInterval(() => {
      acquireLock(report.id, `step${step}`).catch(() => {})
    }, 60 * 1000)
    return () => {
      clearInterval(heartbeat)
      releaseLock(report.id).catch(() => {})
    }
  }, [report?.id, step])

  useEffect(() => {
    if (!report?.id) return
    const channel = supabase
      .channel(`dental_report_${report.id}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'dental_reports', filter: `id=eq.${report.id}` }, (payload) => {
        const next = payload.new
        if (!next) return
        setReport(prev => ({ ...prev, locked_by: next.locked_by, locked_at: next.locked_at, current_step: next.current_step, progress_stage: next.progress_stage, updated_at: next.updated_at }))
      })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [report?.id])

  useEffect(() => {
    if (!hydratedRef.current || !report?.id) return
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    setSaveState('pending')
    saveTimerRef.current = setTimeout(async () => {
      // 진행 단계는 "지금 보고 있는 화면 번호"가 아니라 채워진 데이터에서 계산한다.
      // 예전엔 화면 번호를 그대로 썼기 때문에, 3단계까지 끝난 환자를 발송자가 열어
      // 1단계를 잠깐 보기만 해도 진행도가 뒤로 물러난 채 저장됐다.
      const statuses = getStepStatuses({
        ...report,
        clinical_form: clinicalForm,
        staff_form: staffForm,
        sections: editedContent,
        selected_case_ids: selectedCaseIds,
        selected_strength_ids: selectedStrengthIds,
        tag_suggestions: tagSuggestions,
        photos,
      })
      const progress = maxStage(report.progress_stage || 'registered', deriveStage(statuses))
      const patch = {
        clinical_form: clinicalForm,
        staff_form: staffForm,
        selected_case_ids: selectedCaseIds,
        selected_strength_ids: selectedStrengthIds,
        selected_case_tags: selectedCaseTags,
        selected_strength_tags: selectedStrengthTags,
        progress_stage: report.progress_stage === 'done' ? 'done' : progress,
      }
      if (editedContent) patch.sections = editedContent
      if (tagSuggestions) patch.tag_suggestions = tagSuggestions
      setSaveState('saving')
      try {
        await updateReport(report.id, patch)
        setLastSavedAt(new Date())
        setSaveState('saved')
      } catch (err) {
        console.error('autosave failed', err)
        setSaveState('idle')
      }
    }, 1500)
    return () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current) }
  }, [clinicalForm, staffForm, editedContent, selectedCaseIds, selectedStrengthIds, selectedCaseTags, selectedStrengthTags, tagSuggestions, photos, step, report?.id])

  const otherPcEditing = useMemo(() => isOtherPcEditing(report, `step${step}`), [report, step])

  // 진행 표시용 스냅샷 — DB 에 저장된 행 위에 아직 저장 전인 로컬 입력을 덮어 씌운다.
  // 주치의·상담자·발송자가 서로 다른 PC 에서 열기 때문에, 진행도는 화면 위치가 아니라
  // 이 데이터에서 나와야 한다 (판정 규칙은 lib/progress.js).
  const liveReport = useMemo(() => ({
    ...report,
    clinical_form: clinicalForm,
    staff_form: staffForm,
    sections: editedContent,
    selected_case_ids: selectedCaseIds,
    selected_strength_ids: selectedStrengthIds,
    tag_suggestions: tagSuggestions,
    photos,
  }), [report, clinicalForm, staffForm, editedContent, selectedCaseIds, selectedStrengthIds, tagSuggestions, photos])
  const stepStatuses = useMemo(() => getStepStatuses(liveReport), [liveReport])

  // 선택된 id → 실제 객체 배열 (순서 유지)
  const selectedCases = useMemo(() => {
    const map = new Map(allCases.map(c => [c.id, c]))
    return selectedCaseIds.map(id => map.get(id)).filter(Boolean)
  }, [allCases, selectedCaseIds])
  const selectedStrengths = useMemo(() => {
    const map = new Map(allStrengths.map(s => [s.id, s]))
    return selectedStrengthIds.map(id => map.get(id)).filter(Boolean)
  }, [allStrengths, selectedStrengthIds])

  const summary = useMemo(() => {
    const auto = buildAutoSummary(clinicalForm, formConfig?.diagnosis)
    const saved = clinicalForm.summary || {}
    const combined = (saved.combined && saved.combined.length > 0)
      ? saved.combined
      : buildCombinedSummary(clinicalForm, formConfig?.diagnosis)
    return {
      combined,
      // 하위호환: 구 코드 경로/브로셔 등이 섹션별 필드 참조할 수 있어 유지
      skeletal: saved.skeletal !== undefined && saved.skeletal !== '' ? saved.skeletal : auto.skeletal,
      dental:   saved.dental   !== undefined && saved.dental   !== '' ? saved.dental   : auto.dental,
      etc:      saved.etc      !== undefined && saved.etc      !== '' ? saved.etc      : auto.etc,
      treatmentPlans: (clinicalForm.treatmentPlans || []).map((_, i) =>
        (saved.treatmentPlans && saved.treatmentPlans[i]) || auto.treatmentPlans[i] || ''
      ),
      overall: saved.overall !== undefined && saved.overall !== '' ? saved.overall : auto.overall,
    }
  }, [clinicalForm, formConfig])

  const composeViaWorkerOrFallback = async () => {
    const prompt = await buildComposePrompt({ summary, staffForm })
    if (!prompt) return getEmptyDraft()

    // VPS 워커(Claude Opus → Codex 구독). 평소 30초 안팎.
    // Claude 가 실패해 Codex 로 넘어가는 경우까지 기다리도록 3분.
    const raw = await runJobWithFallback(
      'compose',
      { systemPrompt: prompt.systemPrompt, userMessage: prompt.userMessage, expectJson: true },
      { reportId: report?.id, timeoutMs: 180_000 }
    )
    return postProcessComposeResult(raw)
  }

  // 손으로 고친 본문이 있는지 — AI 재생성은 이걸 통째로 날리므로 항상 먼저 확인한다
  const hasEditedBody = !!(editedContent?.body && editedContent.body.replace(/<[^>]+>/g, '').trim())

  const confirmOverwriteEdits = () => {
    if (!hasEditedBody) return true
    return confirm(
      '지금까지 편집한 본문이 AI 가 새로 쓴 본문으로 완전히 교체됩니다.\n' +
      '(삽입한 사진은 유지되지만, 고쳐 쓴 문장은 되돌릴 수 없습니다)\n\n' +
      '그래도 새로 작성할까요?'
    )
  }

  // AI 초안 ↔ 사용자 편집본 차이를 누적한다 (설정 › 학습 탭 [패턴 분석] 의 재료).
  // 같은 내용을 중복 적재하지 않도록 마지막으로 넣은 본문을 기억해 둔다.
  const lastLoggedBodyRef = useRef('')
  const flushLearningLog = (bodyOverride) => {
    const draftBody = refinedContent?.aiDraftBody || refinedContent?.body
    const editedBody = typeof bodyOverride === 'string' ? bodyOverride : editedContent?.body
    if (!report?.id || !draftBody || !editedBody) return
    if (editedBody === draftBody) return                  // 손 안 댐
    if (editedBody === lastLoggedBodyRef.current) return   // 이미 적재함
    lastLoggedBodyRef.current = editedBody
    saveEditLearningLog({
      reportId: report.id,
      clinicalForm,
      staffForm,
      draftBody,
      editedBody,
    }).catch(() => {})
  }

  // AI 결과를 초안·편집본 양쪽에 세팅.
  // 초안 원본(aiDraftBody)은 편집본 안에 같이 들어가 자동저장으로 DB(sections)까지 따라간다.
  const applyComposeResult = (result) => {
    // 기존 body에 삽입된 사진을 섹션별로 보존 (AI 재호출 시 분실 방지)
    const preservedImages = extractImagesBySection(editedContent?.body || '')
    const mergedBody = reinsertImagesBySection(result.body || '', preservedImages)
    // 본문을 새로 써도 이 진단서에서 바꿔 둔 케이스 제목은 유지한다
    const merged = {
      ...result, body: mergedBody, aiDraftBody: mergedBody,
      ...(editedContent?.caseTitles ? { caseTitles: editedContent.caseTitles } : {}),
    }
    setRefinedContent(merged)
    setEditedContent(JSON.parse(JSON.stringify(merged)))
    lastLoggedBodyRef.current = ''
  }

  const handleComposeAndNext = async () => {
    if (!confirmOverwriteEdits()) return
    setIsComposing(true)
    try {
      // 갈아엎기 전에 지금까지의 수정 내역을 학습 기록으로 남긴다
      flushLearningLog()
      const result = await composeViaWorkerOrFallback()
      applyComposeResult(result)
      setStep(3)
    } catch (err) {
      alert('AI 작성 실패: ' + err.message)
    } finally { setIsComposing(false) }
  }

  const handleSave = async () => {
    if (!report?.id) return
    setIsSaving(true)
    try {
      const uploadedPhotos = []
      for (const photo of photos) {
        if (photo?.file) {
          const fileName = `${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`
          const file = await compressImage(photo.file)
          const { error } = await supabase.storage.from('dental-reports').upload(fileName, file, { contentType: file.type, cacheControl: IMAGE_CACHE_CONTROL })
          if (error) throw error
          const url = (await signPaths(supabase, [fileName]))[fileName]
          if (!url) throw new Error('사진 주소를 만들지 못했습니다')
          uploadedPhotos.push({ ...photo, file: undefined, preview: undefined, url })
        } else {
          uploadedPhotos.push({ ...photo, file: undefined, preview: undefined })
        }
      }
      // 학습 로그 백그라운드 적재 — AI 초안과 사용자 수정본 차이 누적
      flushLearningLog()
      const expiresAt = new Date(); expiresAt.setDate(expiresAt.getDate() + 90)
      await updateReport(report.id, {
        sections: editedContent,
        photos: uploadedPhotos,
        clinical_form: clinicalForm,
        staff_form: staffForm,
        selected_case_ids: selectedCaseIds,
        selected_strength_ids: selectedStrengthIds,
        selected_case_tags: selectedCaseTags,
        selected_strength_tags: selectedStrengthTags,
        expires_at: expiresAt.toISOString(),
        progress_stage: 'done',
      })
      // 환자용 짧은 링크 (r.primes.co.kr/<코드>). 코드를 못 만들면 긴 링크로 대신한다.
      let link
      try {
        link = shortLink(await ensureShortCode(report.id))
      } catch (e) {
        console.error('short code failed', e)
        link = `${window.location.origin}/dental-report/report/${report.id}`
      }
      setSavedLink(link)
      alert('저장 완료! 링크가 생성되었습니다.')
    } catch (err) {
      alert('저장 실패: ' + err.message)
    } finally { setIsSaving(false) }
  }

  const handleCopyLink = () => {
    if (savedLink) { navigator.clipboard.writeText(savedLink); alert('링크가 복사되었습니다.') }
  }

  // 라이브러리에서 사용 중인 태그 풀
  const casePool = useMemo(() => {
    const m = new Map()
    for (const c of allCases) for (const t of (c.tags || [])) {
      const lc = String(t).toLowerCase(); if (!m.has(lc)) m.set(lc, t)
    }
    return [...m.values()]
  }, [allCases])
  const strengthPool = useMemo(() => {
    const m = new Map()
    for (const s of allStrengths) for (const t of (s.tags || [])) {
      const lc = String(t).toLowerCase(); if (!m.has(lc)) m.set(lc, t)
    }
    return [...m.values()]
  }, [allStrengths])

  // AI 태그 추천 호출 (수동 + 자동)
  const runSuggestTags = async () => {
    if (isSuggestingTags) return
    if (casePool.length === 0 && strengthPool.length === 0) return
    setIsSuggestingTags(true)
    try {
      const result = await suggestTags({ summary, staffForm, casePool, strengthPool })
      const next = { caseTags: normalizeTags(result.caseTags), strengthTags: normalizeTags(result.strengthTags), at: new Date().toISOString() }
      setTagSuggestions(next)
      setSelectedCaseTags(next.caseTags)
      setSelectedStrengthTags(next.strengthTags)
    } catch (err) {
      console.error('suggestTags failed', err)
      alert('AI 태그 추천 실패: ' + err.message)
    } finally {
      setIsSuggestingTags(false)
    }
  }

  // Step 4 첫 진입 시 자동 추천 1회 (캐시 없을 때만)
  useEffect(() => {
    if (step !== 4) return
    if (!hydratedRef.current) return
    if (tagSuggestions) return
    if (casePool.length === 0 && strengthPool.length === 0) return
    runSuggestTags()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, hydratedRef.current, casePool.length, strengthPool.length, tagSuggestions])

  // 진단서 디자이너에서 figcaption 편집 시 body HTML에 반영
  const handleUpdateCaption = (imgSrc, newCaption) => {
    if (!editedContent?.body || !imgSrc) return
    try {
      const parser = new DOMParser()
      const doc = parser.parseFromString(`<div id="root">${editedContent.body}</div>`, 'text/html')
      const root = doc.getElementById('root')
      if (!root) return
      const targets = root.querySelectorAll(`img[src="${imgSrc}"]`)
      let changed = false
      targets.forEach(img => {
        let fig = img.closest('figure')
        if (!fig) {
          fig = document.createElement('figure')
          img.parentNode.insertBefore(fig, img)
          fig.appendChild(img)
        }
        let cap = fig.querySelector('figcaption')
        if (!cap) {
          cap = document.createElement('figcaption')
          fig.appendChild(cap)
        }
        if (cap.textContent !== newCaption) {
          cap.textContent = newCaption
          changed = true
        }
      })
      if (changed) setEditedContent({ ...editedContent, body: root.innerHTML })
    } catch (err) { console.warn('caption update failed', err) }
  }

  /**
   * 케이스 제목을 이 진단서에서만 바꾼다 — 라이브러리 원본은 두고 sections.caseTitles 에만 적는다.
   * 한 케이스가 여러 태그에 걸쳐 있어(예: 치아 벌어짐 + 돌출입) 원래 제목이 이 환자에게 안 맞을 때 쓴다.
   * 비우거나 원래 제목과 같게 되돌리면 덮어쓴 값을 지운다.
   * 함수형 업데이트: 연달아 고쳐도 앞선 수정이 옛 상태에 덮이지 않게.
   */
  const handleUpdateCaseTitle = (caseId, title) => {
    if (!caseId) return
    const original = String(allCases.find(c => c.id === caseId)?.title || '').trim()
    const next = String(title || '').trim()
    setEditedContent(prev => {
      if (!prev) return prev
      const map = { ...(prev.caseTitles || {}) }
      if (!next || next === original) delete map[caseId]
      else map[caseId] = next
      return { ...prev, caseTitles: map }
    })
  }

  // 진단서 디자이너에서 맞춤 안내 편집
  const handleUpdateNote = (newNote) => {
    if (newNote === editedContent?.personalNote) return
    setEditedContent({ ...editedContent, personalNote: newNote })
  }

  // "디자인하기" 버튼 (step 4) — AI 재호출해서 레이아웃 새로 생성.
  // 기존 body의 섹션별 사진은 보존, 텍스트와 섹션 구조는 새로 생성.
  // 헤더 탭 클릭은 그냥 changeStep(5)로 이동만 (재생성 없음).
  const handleRedesign = async () => {
    if (!confirmOverwriteEdits()) return
    setIsComposing(true)
    try {
      flushLearningLog()
      const result = await composeViaWorkerOrFallback()
      applyComposeResult(result)
      setDesignerKey(k => k + 1)
      setStep(5)
    } catch (err) {
      alert('디자인 재생성 실패: ' + err.message)
    } finally { setIsComposing(false) }
  }

  // 📍 마킹 모달 열기 (이미지 src + 현재 마킹 전달)
  const handleOpenMarker = (src, markings) => {
    if (!src) return
    setMarkerTarget({ src, markings: Array.isArray(markings) ? markings : [] })
  }

  // 📍 마킹 저장: body HTML에서 해당 img 찾아 data-markings 속성 갱신
  const handleSaveMarkings = (markings) => {
    const target = markerTarget
    if (!target || !editedContent?.body) { setMarkerTarget(null); return }
    try {
      const parser = new DOMParser()
      const doc = parser.parseFromString(`<div id="root">${editedContent.body}</div>`, 'text/html')
      const root = doc.getElementById('root')
      if (!root) { setMarkerTarget(null); return }
      const imgs = root.querySelectorAll(`img[src="${target.src}"]`)
      const serialized = serializeMarkings(markings)
      let changed = false
      imgs.forEach(img => {
        if (serialized) img.setAttribute('data-markings', serialized)
        else img.removeAttribute('data-markings')
        changed = true
      })
      if (changed) {
        setEditedContent({ ...editedContent, body: root.innerHTML })
        // 3단계 편집기가 열려 있으면 그쪽 DOM 도 같이 고쳐야 한다.
        // 편집기는 본문을 최초 1회만 넣기 때문에, 안 고치면 다음 commit 때 마킹이 덮인다.
        editorMarkPatchRef.current?.(target.src, serialized)
        setDesignerKey(k => k + 1)  // 브로셔 강제 remount (parseSections 재실행)
      }
    } catch (err) { console.warn('markings update failed', err) }
    setMarkerTarget(null)
  }

  // 단계 전환 핸들러: 업로드 중 차단 + 편집 flush
  const changeStep = (num) => {
    if (num === step) return
    if (isUploadingPhoto) {
      alert('사진 업로드 중입니다. 완료 후 이동해주세요.')
      return
    }
    // 활성 포커스 flush — ContentEditor/figcaption onBlur → commit 보장
    if (document.activeElement instanceof HTMLElement) {
      try { document.activeElement.blur() } catch { /* noop */ }
    }
    // ContentEditor의 최신 innerHTML을 강제로 state에 밀어넣음
    let latestBody = editedContent?.body
    if (editorCommitRef.current) {
      try {
        const html = editorCommitRef.current()
        if (typeof html === 'string') latestBody = html
      } catch { /* noop */ }
    }
    // 3단계(초안 편집)를 떠나는 순간이 "수정이 끝난 시점" — 이때 학습 기록을 남긴다.
    // 예전엔 5단계 [저장 + 링크 생성] 에서만 남겨서 사실상 한 건도 안 쌓였다.
    if (step === 3) flushLearningLog(latestBody)
    // 디자이너(→5)로 이동이면 브로셔 강제 remount
    if (num === 5) {
      setDesignerKey(k => k + 1)
    }
    // 약간의 지연 후 setStep (commit이 동기 setState를 스케줄할 시간 부여)
    setTimeout(() => setStep(num), 0)
  }

  if (loadError) {
    return (
      <div style={loadErrS.wrap}>
        <div style={loadErrS.card}>
          <h2 style={{ margin: 0 }}>⚠️ {loadError}</h2>
          <button onClick={() => navigate('/')} style={loadErrS.btn}>대시보드로 돌아가기</button>
        </div>
      </div>
    )
  }

  if (!report) return <div style={loadErrS.wrap}>불러오는 중…</div>

  const stage = PROGRESS_STAGES[report.progress_stage] || PROGRESS_STAGES.registered

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', fontFamily: "'Pretendard', sans-serif" }}>
      {otherPcEditing && (
        <div style={bannerS.other}>
          ⚠️ 다른 PC에서도 같은 단계를 열고 있습니다. (편집은 가능하나 덮어쓰기 충돌 주의)
        </div>
      )}

      <div style={headerS.bar}>
        <div style={headerS.left}>
          <button onClick={() => navigate('/')} style={{ ...btnStyle('#6b7280'), fontSize: '13px' }}>← 목록</button>
          <span style={{ fontSize: '14px', fontWeight: 600, color: '#1f2937' }}>
            {report.patient_name}
            <span style={{ color: '#9ca3af', fontWeight: 400, marginLeft: '6px' }}>· {report.chart_number}</span>
          </span>
          <ConsultDateButton
            value={report.consult_date}
            onChange={(v) => {
              setReport(r => ({ ...r, consult_date: v }))
              if (report.id) updateReport(report.id, { consult_date: v }).catch(() => {})
            }}
          />
          <span style={{ padding: '2px 8px', borderRadius: '10px', background: stage.color, color: '#fff', fontSize: '11px', fontWeight: 600 }}>
            {stage.label}
          </span>
        </div>

        <div style={headerS.steps}>
          {stepStatuses.map(({ num, label, status }, i) => {
            const tone = STATUS_TONE[status]
            const isCurrent = num === step
            return (
              <div
                key={num}
                onClick={() => changeStep(num)}
                title={`${num}. ${label} — ${tone.text}`}
                style={{ display: 'flex', alignItems: 'center', gap: '6px', opacity: isCurrent ? 1 : tone.opacity, cursor: isUploadingPhoto ? 'not-allowed' : 'pointer' }}
              >
                <div style={{
                  width: '22px', height: '22px', borderRadius: '50%',
                  background: tone.color,
                  color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', fontWeight: 700,
                  // 지금 보고 있는 단계는 색이 아니라 테두리로 표시한다.
                  // 색까지 겸하면 '내 위치'와 '완료됨'이 섞여 진행도를 못 읽는다.
                  outline: isCurrent ? '2px solid #b5976a' : 'none',
                  outlineOffset: '2px',
                }}>{status === 'done' ? '✓' : num}</div>
                <span style={{
                  fontSize: '13px',
                  fontWeight: isCurrent || status === 'done' ? 600 : 400,
                  color: isCurrent ? '#1a1a18' : status === 'empty' ? '#9ca3af' : '#4b5563',
                }}>{label}</span>
                {i < stepStatuses.length - 1 && <span style={{ color: '#d1d5db', margin: '0 2px' }}>→</span>}
              </div>
            )
          })}
        </div>

        <div style={headerS.right}>
          <span style={{ fontSize: '12px', color: '#9ca3af' }}>{getPcLabel()}</span>
          <button onClick={() => navigate('/settings')} style={{ ...btnStyle('#374151'), fontSize: '13px', padding: '8px 14px' }}>AI 설정</button>
          {step === 5 && savedLink && (
            <span
              title="환자용 링크 (드래그해서 선택 가능)"
              style={{ fontSize: '14px', fontWeight: 600, color: '#374151', background: '#f3f4f6', border: '1px solid #d1d5db', borderRadius: '6px', padding: '7px 10px', userSelect: 'all', whiteSpace: 'nowrap', maxWidth: '340px', overflow: 'hidden', textOverflow: 'ellipsis' }}
            >{savedLink.replace(/^https?:\/\//, '')}</span>
          )}
          {step === 5 && savedLink && <button onClick={handleCopyLink} style={btnStyle('#6a9b7a')}>링크 복사</button>}
          {step === 5 && <button onClick={handleSave} disabled={isSaving} style={btnStyle('#b5976a')}>{isSaving ? '저장 중...' : '저장 + 링크 생성'}</button>}
        </div>
      </div>

      <div ref={contentRef} style={{ flex: 1, overflow: 'auto', background: step === 5 ? '#1a1a18' : '#fafafa' }}>

        {step === 1 && (
          <div style={{ maxWidth: '860px', margin: '0 auto', padding: '24px' }}>
            <ClinicalForm
              value={clinicalForm}
              onChange={setClinicalForm}
              page={clinicalPage}
              onPageChange={setClinicalPage}
              diagnosisConfig={formConfig?.diagnosis}
              treatmentConfig={formConfig?.treatment}
            />
            {clinicalPage === 3 && (
              <button onClick={() => setStep(2)} style={{ ...btnStyle('#b5976a'), width: '100%', padding: '14px', fontSize: '16px', marginTop: '16px' }}>
                다음: 상담 관리 →
              </button>
            )}
          </div>
        )}

        {step === 2 && (
          <div style={{ maxWidth: '860px', margin: '0 auto', padding: '24px' }}>
            <div style={infoBoxS.amber}>
              💡 환자 성향·의지·특이 상황이 AI 작성의 <strong>문체</strong>를 결정합니다. 내용은 이전 단계의 정리를 그대로 사용합니다.
            </div>
            <div style={{ background: '#fff', borderRadius: '12px', padding: '24px', border: '1px solid #e5e7eb' }}>
              <StaffForm value={staffForm} onChange={setStaffForm} />
            </div>
            {hasEditedBody ? (
              <>
                <button onClick={() => changeStep(3)} style={{ ...btnStyle('#b5976a'), width: '100%', padding: '16px', fontSize: '16px', fontWeight: 700, marginTop: '16px' }}>
                  다음: 초안 →
                </button>
                <button onClick={handleComposeAndNext} disabled={isComposing} style={regenBtnS}>
                  {isComposing ? '🤖 AI 작성 중…' : '🪄 AI 로 초안 새로 쓰기 (편집한 본문은 사라집니다)'}
                </button>
              </>
            ) : (
              <button onClick={handleComposeAndNext} disabled={isComposing} style={{ ...btnStyle('#b5976a'), width: '100%', padding: '16px', fontSize: '16px', fontWeight: 700, marginTop: '16px' }}>
                {isComposing ? 'AI 작성 중...' : '다음: AI 작성 →'}
              </button>
            )}
          </div>
        )}

        {/*
          초안(본문)이 아직 없는데 단계 탭으로 3·5단계에 들어온 경우.
          두 단계 모두 본문이 있을 때만 그리게 되어 있어, 예전엔 아무것도 안 그려져
          5단계는 검은 배경만, 3단계는 빈 화면만 남았다.
        */}
        {(step === 3 || step === 5) && !editedContent && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '80px 24px' }}>
            <div style={{ maxWidth: 480, width: '100%', background: '#fff', borderRadius: 16, padding: '32px 28px', textAlign: 'center', boxShadow: '0 20px 60px rgba(0,0,0,0.25)' }}>
              <div style={{ fontSize: 17, fontWeight: 700, color: '#1a1a18', marginBottom: 12 }}>아직 AI 초안이 없습니다</div>
              <div style={{ fontSize: 14, lineHeight: 1.8, color: '#5a5a55', marginBottom: 24, wordBreak: 'keep-all' }}>
                {step === 5 ? '진단서 디자이너' : '초안 편집'}은 AI가 쓴 본문이 있어야 열립니다.<br />
                <strong>2단계 상담 관리</strong>에서 환자 성향을 확인한 뒤 <strong>다음: AI 작성</strong>을 눌러 주세요.<br />
                고르신 케이스·어필포인트는 그대로 남아 있습니다.
              </div>
              <button onClick={() => changeStep(2)} style={{ ...btnStyle('#b5976a'), width: '100%', padding: '14px', fontSize: 15, fontWeight: 700 }}>
                ← 2단계 상담 관리로 가기
              </button>
            </div>
          </div>
        )}

        {step === 3 && editedContent && (
          <div style={{ display: 'flex', height: 'calc(100vh - 60px)' }}>
            <div style={{ flex: 1, overflow: 'auto', padding: '24px', borderRight: '1px solid #e5e7eb' }}>
              <div style={infoBoxS.green}>
                ✨ AI가 정리 소스와 환자 성향을 반영해 작성했습니다. 내용을 최종 확인·수정하세요.
              </div>
              <ContentEditor original={refinedContent} edited={editedContent} onChange={setEditedContent} onUploadingChange={setIsUploadingPhoto} commitRef={editorCommitRef} markPatchRef={editorMarkPatchRef} onOpenMarker={handleOpenMarker} />
              <button
                onClick={() => changeStep(4)}
                disabled={isUploadingPhoto}
                style={{
                  ...btnStyle('#c45c5c'),
                  width: '100%', padding: '16px', fontSize: '18px', fontWeight: 700, marginTop: '16px',
                  opacity: isUploadingPhoto ? 0.55 : 1,
                  cursor: isUploadingPhoto ? 'not-allowed' : 'pointer',
                }}
              >
                {isUploadingPhoto ? '📤 사진 업로드 중... 완료 후 이동됩니다' : '다음: 케이스 · 어필포인트 →'}
              </button>
            </div>
            <div style={{ width: '420px', background: '#1a1a18', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '24px', overflow: 'auto', flexShrink: 0 }}>
              <div style={{ width: '375px', minHeight: '667px', background: '#fff', borderRadius: '24px', overflow: 'hidden', boxShadow: '0 25px 50px rgba(0,0,0,0.3)' }}>
                <BrochurePreview
                  patientName={report.patient_name}
                  consultDate={report.consult_date}
                  content={editedContent}
                  photos={photos}
                  cases={selectedCases} onUpdateCaseTitle={handleUpdateCaseTitle}
                  strengths={selectedStrengths}
                  mode="preview"
                  allowMarking
                  onOpenMarker={handleOpenMarker}
                />
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div style={{ display: 'flex', height: 'calc(100vh - 60px)' }}>
            <div style={{ flex: 1, overflow: 'auto', padding: '24px', borderRight: '1px solid #e5e7eb' }}>
              <div style={infoBoxS.amber}>
                💡 이 환자의 진단서에 포함할 <strong>유사 치료 사례</strong>와 <strong>어필포인트</strong>를 선택하세요. (복수 선택 / 선택 안 함 모두 가능)
              </div>
              <CaseStrengthSelector
                cases={allCases}
                strengths={allStrengths}
                selectedCaseIds={selectedCaseIds}
                selectedStrengthIds={selectedStrengthIds}
                onChangeCases={setSelectedCaseIds}
                onChangeStrengths={setSelectedStrengthIds}
                caseTags={selectedCaseTags}
                strengthTags={selectedStrengthTags}
                onChangeCaseTags={setSelectedCaseTags}
                onChangeStrengthTags={setSelectedStrengthTags}
                onSuggestTags={runSuggestTags}
                isSuggesting={isSuggestingTags}
              />
              <button
                onClick={() => changeStep(5)}
                disabled={isComposing}
                style={{
                  ...btnStyle('#c45c5c'),
                  width: '100%', padding: '16px', fontSize: '18px', fontWeight: 700, marginTop: '16px',
                  opacity: isComposing ? 0.6 : 1,
                  cursor: isComposing ? 'not-allowed' : 'pointer',
                }}
              >
                다음: 진단서 디자이너 →
              </button>
              <button onClick={handleRedesign} disabled={isComposing} style={regenBtnS}>
                {isComposing ? '🤖 AI가 본문 재생성 중…' : '🪄 AI 로 본문 새로 쓰기 (편집한 본문은 사라집니다)'}
              </button>
              <div style={{ fontSize: 12, color: '#9ca3af', textAlign: 'center', marginTop: 8 }}>
                편집한 초안이 그대로 진단서가 됩니다. 위 버튼은 이동만 하고 본문을 건드리지 않습니다.<br />
                아래 <strong>AI 로 본문 새로 쓰기</strong> 는 본문을 처음부터 다시 만듭니다 (사진은 섹션별로 보존).
              </div>
            </div>
            <div style={{ width: '420px', background: '#1a1a18', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '24px', overflow: 'auto', flexShrink: 0 }}>
              <div style={{ width: '375px', minHeight: '667px', background: '#fff', borderRadius: '24px', overflow: 'hidden', boxShadow: '0 25px 50px rgba(0,0,0,0.3)' }}>
                <BrochurePreview
                  patientName={report.patient_name}
                  consultDate={report.consult_date}
                  content={editedContent}
                  photos={photos}
                  cases={selectedCases} onUpdateCaseTitle={handleUpdateCaseTitle}
                  strengths={selectedStrengths}
                  mode="preview"
                />
              </div>
            </div>
          </div>
        )}

        {step === 5 && editedContent && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '20px 0' }}>
            <div style={{ width: '100%', maxWidth: '800px', background: '#fff', borderRadius: '16px', overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,0.3)' }}>
              <BrochurePreview
                key={designerKey}
                patientName={report.patient_name}
                consultDate={report.consult_date}
                content={editedContent}
                photos={photos}
                cases={selectedCases} onUpdateCaseTitle={handleUpdateCaseTitle}
                strengths={selectedStrengths}
                mode="design"
                allowMarking={false}
                onUpdateCaption={handleUpdateCaption}
                onUpdateNote={handleUpdateNote}
              />
            </div>
          </div>
        )}
      </div>

      {markerTarget && (
        <PhotoMarkerModal
          src={markerTarget.src}
          initialMarkings={markerTarget.markings}
          onSave={handleSaveMarkings}
          onClose={() => setMarkerTarget(null)}
        />
      )}

      <SaveBadge state={saveState} at={lastSavedAt} />
    </div>
  )
}

function ConsultDateButton({ value, onChange }) {
  const inputRef = useRef(null)
  const open = () => {
    const el = inputRef.current
    if (!el) return
    if (typeof el.showPicker === 'function') {
      try { el.showPicker(); return } catch { /* fallthrough */ }
    }
    el.click()
  }
  const display = value || '날짜 선택'
  return (
    <span style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        type="button"
        onClick={open}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '4px 10px',
          background: '#fff',
          border: '1px solid #d1d5db',
          borderRadius: 6,
          fontSize: 12,
          fontWeight: 500,
          color: value ? '#1f2937' : '#9ca3af',
          cursor: 'pointer',
          fontFamily: 'inherit',
          lineHeight: 1.6,
        }}
        title="상담 날짜 선택"
      >
        <span style={{ fontSize: 13 }}>📅</span>
        <span style={{ color: '#6b7280', fontSize: 11 }}>상담일</span>
        <span>{display}</span>
      </button>
      <input
        ref={inputRef}
        type="date"
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, pointerEvents: 'none' }}
        tabIndex={-1}
        aria-hidden
      />
    </span>
  )
}

function SaveBadge({ state, at }) {
  const label =
    state === 'saving' ? '💾 저장 중…' :
    state === 'pending' ? '✏️ 입력 중…' :
    state === 'saved' && at ? `💾 자동 저장됨 · ${timeAgo(at)}` :
    ''
  if (!label) return null
  // 헤더 안에 두면 배지가 나타났다 사라질 때 헤더 높이가 변해 본문이 밀린다.
  // 레이아웃 흐름 밖(fixed)에 띄워 어떤 상태에서도 페이지가 움직이지 않게 한다.
  return (
    <div style={{
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      zIndex: 60,
      pointerEvents: 'none',
      fontSize: '12px',
      color: state === 'saving' ? '#8a6d3b' : '#4b5563',
      background: 'rgba(255,255,255,0.95)',
      border: '1px solid #e5e7eb',
      padding: '6px 12px',
      borderRadius: '999px',
      boxShadow: '0 2px 8px rgba(0,0,0,0.12)',
      whiteSpace: 'nowrap',
    }}>{label}</div>
  )
}

// AI 재생성처럼 "되돌릴 수 없는" 보조 동작 — 기본 버튼보다 눈에 덜 띄게
const regenBtnS = {
  width: '100%', padding: '9px', marginTop: '8px',
  background: '#fff', color: '#8a6d3b',
  border: '1px dashed #d4c8b4', borderRadius: '8px',
  fontSize: '12px', fontWeight: 600, cursor: 'pointer',
  fontFamily: 'inherit',
}

const btnStyle = (color) => ({
  padding: '10px 20px', background: color, color: '#fff', border: 'none', borderRadius: '8px',
  fontSize: '14px', fontWeight: 600, cursor: 'pointer',
})

const headerS = {
  bar: {
    display: 'grid',
    gridTemplateColumns: '1fr auto 1fr',
    alignItems: 'center',
    padding: '10px 20px',
    background: '#fff',
    borderBottom: '1px solid #e5e7eb',
    gap: '16px',
    flexShrink: 0,
    zIndex: 10,
  },
  left: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', justifySelf: 'start', minWidth: 0 },
  steps: { display: 'flex', alignItems: 'center', gap: '4px', justifySelf: 'center', whiteSpace: 'nowrap' },
  right: { display: 'flex', gap: '8px', alignItems: 'center', justifySelf: 'end', minWidth: 0 },
}

const bannerS = {
  other: { padding: '8px 20px', background: '#fef3c7', color: '#92400e', borderBottom: '1px solid #fbbf24', fontSize: '13px', textAlign: 'center' },
}

const infoBoxS = {
  amber: { background: '#f5f2ed', border: '1px solid #d4c8b4', borderRadius: '8px', padding: '10px 14px', fontSize: '13px', color: '#5a5a55', marginBottom: '16px' },
  green: { background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '8px', padding: '10px 14px', fontSize: '13px', color: '#065f46', marginBottom: '16px' },
}

const loadErrS = {
  wrap: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', fontFamily: "'Pretendard', sans-serif" },
  card: { padding: '40px', background: '#fff', borderRadius: '12px', textAlign: 'center', boxShadow: '0 4px 12px rgba(0,0,0,0.1)' },
  btn: { marginTop: '20px', padding: '10px 24px', background: '#b5976a', color: '#fff', border: 'none', borderRadius: '8px', fontSize: '14px', fontWeight: 600, cursor: 'pointer' },
}
