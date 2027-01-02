import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { photoPaths, replacePhotos } from '../lib/photoUrls'
import BrochurePreview from '../components/BrochurePreview'
import { migrateToNewFormat } from '../lib/gemini'
import { loadCasesFromSheet } from '../lib/caseSheet'

export const REPORT_NOT_FOUND = '상담 리포트를 찾을 수 없습니다.'

// 짧은 링크(/r/:code) 화면도 같은 모양을 쓴다.
export function ReportLoading() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', background: '#f5f2ed', fontFamily: "'Nanum Myeongjo', serif" }}>
      <div style={{ textAlign: 'center', color: '#5a5a55' }}>불러오는 중...</div>
    </div>
  )
}

export function ReportNotice({ message }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', background: '#f5f2ed', fontFamily: "'Nanum Myeongjo', serif" }}>
      <div style={{ textAlign: 'center', padding: '40px', background: '#fff', borderRadius: '16px', boxShadow: '0 4px 12px rgba(0,0,0,0.1)', maxWidth: '320px' }}>
        <div style={{ fontSize: '16px', fontWeight: 600, color: '#1a1a18', marginBottom: '8px' }}>프라임에스 치과교정과</div>
        <div style={{ fontSize: '14px', color: '#5a5a55' }}>{message}</div>
      </div>
    </div>
  )
}

/** 비공개 보관함의 사진을 이 리포트 전용 기한 있는 주소로 바꾼다. 실패해도 글은 보여 준다. */
async function withPhotos(data) {
  const text = JSON.stringify(data)
  if (data.expired || !photoPaths(text).length) return data
  try {
    const { data: r } = await supabase.functions.invoke('clinic-photos', { body: { app: 'dental', id: data.id } })
    return r?.urls ? JSON.parse(replacePhotos(text, r.urls)) : data
  } catch { return data }
}

export default function ReportView() {
  const { reportId } = useParams()
  const [report, setReport] = useState(null)
  const [selectedCases, setSelectedCases] = useState([])
  const [selectedStrengths, setSelectedStrengths] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  useEffect(() => {
    loadReport()
  }, [reportId])

  const loadReport = async () => {
    try {
      // 환자(로그인 없음) 화면: 표를 직접 읽지 않고 함수로 — 만료 안 된 진단서의 환자용 칸만 온다
      let { data, error: fetchError } = await supabase.rpc('get_patient_report', { p_id: reportId })

      if (fetchError) throw fetchError
      if (!data) throw new Error('not found')
      data = await withPhotos({ ...data, id: reportId })

      if (data.expired) {
        setError('열람 기간(90일)이 지나 더 이상 볼 수 없습니다. 치과로 문의해 주세요.')
        return
      }

      setReport(data)

      // 선택된 케이스/장점 해결
      const caseIds = Array.isArray(data.selected_case_ids) ? data.selected_case_ids : []
      const strengthIds = Array.isArray(data.selected_strength_ids) ? data.selected_strength_ids : []
      if (caseIds.length || strengthIds.length) {
        // 케이스 정본은 구글시트(Editor 가 고를 때 쓰는 것과 같은 출처).
        // 시트 도입 전 저장된 진단서 호환용 케이스와 장점 카드는 함수가 고른 것만 같이 준다.
        const sheetCases = caseIds.length ? await loadCasesFromSheet() : []
        const legacyCases = Array.isArray(data.legacy_cases) ? data.legacy_cases : []
        const allStrengths = Array.isArray(data.strengths) ? data.strengths : []
        const caseMap = new Map([...legacyCases, ...sheetCases].map(c => [c.id, c]))
        const strengthMap = new Map(allStrengths.map(c => [c.id, c]))
        setSelectedCases(caseIds.map(id => caseMap.get(id)).filter(Boolean))
        setSelectedStrengths(strengthIds.map(id => strengthMap.get(id)).filter(Boolean))
      }
    } catch {
      setError(REPORT_NOT_FOUND)
    } finally {
      setLoading(false)
    }
  }

  if (loading) return <ReportLoading />

  if (error) return <ReportNotice message={error} />

  const content = migrateToNewFormat(report.sections || {})

  return (
    <div style={{ background: '#e8e4de', minHeight: '100vh', fontFamily: "'Nanum Myeongjo', serif" }}>
      <div style={{ maxWidth: '960px', margin: '0 auto', background: '#fff', minHeight: '100vh', boxShadow: '0 0 40px rgba(0,0,0,0.08)' }}>
        <BrochurePreview
          patientName={report.patient_name}
          consultDate={report.consult_date}
          expiresAt={report.expires_at}
          content={content}
          photos={report.photos || []}
          cases={selectedCases}
          strengths={selectedStrengths}
          mode="view"
        />
      </div>
    </div>
  )
}
